/**
 * An S5 peer for the connection tests: a real WebSocket server that speaks the handshake as lib5 0.2.0
 * does (every greeting is answered), knows blobs and registry entries, and can fall silent without
 * closing anything, as a peer does whose network is gone.
 */
import { WebSocket, WebSocketServer } from "ws";
import * as msgpackr from "msgpackr";
import type { AddressInfo } from "node:net";
import { JSCryptoImplementation } from "../../src/api/crypto/js.js";
import { P2P, type P2PTiming } from "../../src/node/p2p.js";
import { S5Node } from "../../src/node/node.js";
import { S5RegistryService } from "../../src/node/registry.js";
import { MemoryLevelStore } from "../../src/kv/memory_level.js";
import { deserializeRegistryEntry } from "../../src/registry/entry.js";

export const crypto = new JSCryptoImplementation();
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export async function until(what: () => unknown, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`waited in vain: ${what}`);
    await sleep(2);
  }
}

export interface Connection {
  socket: WebSocket;
  /** Neither reads nor answers any more; the socket stays open. */
  silent: boolean;
  /** Node id of the client. */
  id?: string;
  greetings: number;
  /** Methods of the messages received while it was not silent. */
  heard: number[];
}

export class Peer {
  connections: Connection[] = [];
  registry = new Map<string, Uint8Array>();
  received: Array<{ revision: number; key: string }> = [];
  locations = new Map<string, Uint8Array>();
  answersSecondGreeting = true;
  answerDelayMs = 0;
  /** Handles nothing before this time, then everything in order. */
  busyUntil = 0;
  /** Busy for this long once it has answered the first greeting. */
  busyAfterGreetingMs = 0;
  /** New connections are accepted but never answered. */
  mute = false;
  private keys!: { publicKey: Uint8Array };
  private constructor(private server: WebSocketServer, readonly port: number) {}

  static async open(port = 0): Promise<Peer> {
    const server = new WebSocketServer({ port });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const peer = new Peer(server, (server.address() as AddressInfo).port);
    peer.keys = await crypto.newKeyPairEd25519(crypto.generateSecureRandomBytes(32));
    server.on("connection", (socket) => peer.accept(socket));
    return peer;
  }

  get uri() { return `ws://localhost:${this.port}/s5/p2p`; }
  get last() { return this.connections[this.connections.length - 1]; }
  get alive() { return this.connections.filter((c) => c.socket.readyState === WebSocket.OPEN).length; }

  private accept(socket: WebSocket) {
    const c: Connection = { socket, silent: this.mute, greetings: 0, heard: [] };
    this.connections.push(c);
    let queue = Promise.resolve();
    socket.on("message", (raw) => {
      const wait = this.busyUntil - performance.timeOrigin - performance.now();
      if (wait > 0 || this.busyUntil) queue = queue.then(() => sleep(Math.max(0, wait))).then(() => this.answer(c, new Uint8Array(raw as Buffer)));
      else void this.answer(c, new Uint8Array(raw as Buffer));
    });
  }

  private async answer(c: Connection, data: Uint8Array) {
    if (c.silent) return;
    c.heard.push(data[0]);
    if (data[0] === 1) {
      const [challenge] = msgpackr.unpack(new Uint8Array([0x91, ...data.subarray(1)])) as [Uint8Array];
      c.id = Buffer.from(challenge.subarray(31, 64)).toString("hex");
      if (++c.greetings > 1 && !this.answersSecondGreeting) return;
      if (this.answerDelayMs) await sleep(this.answerDelayMs);
      const message = new Uint8Array(msgpackr.pack([2, challenge, 3, 0]).subarray(1));
      const signature = await crypto.signEd25519(this.keys as any, message);
      if (!c.silent) c.socket.send(msgpackr.pack([10, this.keys.publicKey, signature, message]).subarray(1));
      if (this.busyAfterGreetingMs && c.greetings === 1) this.busyUntil = performance.timeOrigin + performance.now() + this.busyAfterGreetingMs;
    } else if (data[0] === 13) {
      const [pk] = msgpackr.unpack(new Uint8Array([0x91, ...data.subarray(1)])) as [Uint8Array];
      const entry = this.registry.get(Buffer.from(pk).toString("hex"));
      if (entry) c.socket.send(entry);
    } else if (data[0] === 4) {
      const [hash] = msgpackr.unpack(new Uint8Array([0x92, ...data.subarray(1)])) as [Uint8Array];
      const location = this.locations.get(Buffer.from(hash.subarray(1)).toString("hex"));
      if (location) c.socket.send(location);
    } else if (data[0] === 7) {
      const e = deserializeRegistryEntry(data);
      const key = Buffer.from(e.pk).toString("hex");
      this.received.push({ revision: e.revision, key });
      this.registry.set(key, data);
    }
  }

  /** Make a blob available at `url`. */
  async provide(bytes: Uint8Array, url: string): Promise<Uint8Array> {
    const digest = await crypto.hashBlake3(bytes);
    const part = new TextEncoder().encode(url);
    const list = new Uint8Array([5, 0x1f, ...digest, 3, 0, 0, 0, 127, 1, part.length & 255, part.length >> 8, ...part, 0]);
    const signature = await crypto.signEd25519(this.keys as any, list);
    this.locations.set(Buffer.from(digest).toString("hex"), new Uint8Array([...list, ...this.keys.publicKey, ...signature]));
    return new Uint8Array([0x1f, ...digest]);
  }

  async close(): Promise<void> {
    this.connections.forEach((c) => c.socket.terminate());
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

/** A hundredth of the real times. */
export const FAST: Partial<P2PTiming> = {
  idleMs: 600, staleMs: 200, answerMs: 80, tickMs: 50, openMs: 250, retryMs: 20, maxRetryMs: 200, maxRetryNeverMs: 400,
  stableMs: 300, askAgainMs: 1000, confirmMs: 20, comebackMs: 300,
};

export async function client(peers: Peer[], timing: Partial<P2PTiming> = {}) {
  (globalThis as any).WebSocket = WebSocket;
  const p2p = await P2P.create(crypto);
  Object.assign(p2p.timing, FAST, timing);
  const registry = new S5RegistryService(p2p, await MemoryLevelStore.open());
  p2p.registry = registry;
  const node = new S5Node(crypto);
  node.p2p = p2p;
  node.registry = registry;
  const events: string[] = [];
  p2p.onConnectionChange((s) => events.push(s));
  for (const p of peers) p2p.connectToNode(p.uri);
  if (peers.length) await until(() => p2p.isConnectedToNetwork);
  return { p2p, registry, node, events };
}
