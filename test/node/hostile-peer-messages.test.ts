/**
 * A peer must not be able to end the program with a message (security review 2026-12-30).
 * Before: `socket.onmessage` called the async handler without a catch, so whatever it threw became an
 * unhandled rejection (Node ends the process); and one 306-byte message crashed the native part of
 * the MessagePack decoder, which nothing can catch.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import * as msgpackr from "msgpackr";
import { createRegistryEntry, serializeRegistryEntry } from "../../src/registry/entry.js";
import { Peer, client, crypto, sleep, until } from "./s5-peer.js";

vi.setConfig({ testTimeout: 30000 });

let open: Array<{ close(): unknown }> = [];
const realWebSocket = (globalThis as any).WebSocket;
afterEach(async () => {
  for (const x of open) await x.close();
  open = [];
  (globalThis as any).WebSocket = realWebSocket;
});
async function pair() {
  const s5 = await Peer.open();
  open.push(s5);
  const c = await client([s5], { idleMs: 60000 });
  open.unshift(c.p2p);
  return { s5, c };
}
/** What the process would have died of. */
async function unhandled(work: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const note = (e: unknown) => seen.push(String((e as Error)?.message ?? e));
  process.on("unhandledRejection", note);
  process.on("uncaughtException", note);
  try {
    await work();
    await sleep(150);
  } finally {
    process.off("unhandledRejection", note);
    process.off("uncaughtException", note);
  }
  return seen;
}
/** The connection still does its work: an entry the peer sends afterwards arrives. */
async function stillWorks(s5: Peer, c: Awaited<ReturnType<typeof client>>, n: number) {
  const kp = await crypto.newKeyPairEd25519(new Uint8Array(32).fill(n));
  s5.last.socket.send(serializeRegistryEntry(await createRegistryEntry(kp, new Uint8Array([n]), 1, crypto)));
  await until(async () => (await c.registry.get(kp.publicKey))?.revision === 1);
  expect(c.p2p.isConnectedToNetwork).toBe(true);
  expect(s5.connections).toHaveLength(1);
}

describe("messages a peer sends that cannot be read", () => {
  test("are dropped: nothing is left unhandled, and the connection goes on working", async () => {
    const { s5, c } = await pair();
    const stranger = await crypto.newKeyPairEd25519(new Uint8Array(32).fill(9));
    const forged = msgpackr.pack([10, stranger.publicKey, new Uint8Array(64), new Uint8Array([3, 1, 2])]).subarray(1);
    const messages: Uint8Array[] = [
      new Uint8Array([0x05, 1, 2, 3]), // a storage location cut off
      new Uint8Array([0x05, ...new Uint8Array(120)]), // one with a key type that does not exist
      new Uint8Array([10, 0xc1, 0xc1]), // a signed message that is no MessagePack
      new Uint8Array([10, 1, 2, 3]), // one whose fields are numbers
      new Uint8Array([0x01]), // a greeting without a challenge
      new Uint8Array([0x07, 1, 2]), // a registry entry cut off
      new Uint8Array(forged), // a wrong signature
      new Uint8Array(0),
    ];
    const seen = await unhandled(async () => {
      for (const m of messages) s5.last.socket.send(m);
    });
    expect(seen).toEqual([]);
    await stillWorks(s5, c, 5);
  });

  test("the message that crashed the native decoder is dropped as well", async () => {
    const { s5, c } = await pair();
    const seen = await unhandled(async () => {
      for (const first of [0x01, 10]) {
        const killer = new Uint8Array(306).fill(0x41);
        killer.set([first, 0xdb, 0xff, 0xff, 0xff, 0xff]);
        s5.last.socket.send(killer);
      }
    });
    expect(seen).toEqual([]);
    await stillWorks(s5, c, 6);
  });
});

describe("a peer that sends text instead of bytes", () => {
  // `ws` hands a text frame over as a string, whatever `binaryType` says, and `new Uint8Array("9999…")`
  // throws before the handler that catches is reached.
  test("ends nothing: the frames are dropped and the connection goes on working", async () => {
    const { s5, c } = await pair();
    const seen = await unhandled(async () => {
      for (const text of ["99999999999999999999", "hello", "", "7"]) s5.last.socket.send(text);
    });
    expect(seen).toEqual([]);
    await stillWorks(s5, c, 6);
  });

  test("a large message is not unfolded into a list of numbers first", async () => {
    const { s5, c } = await pair();
    const before = process.memoryUsage().rss;
    const seen = await unhandled(async () => {
      s5.last.socket.send(new Uint8Array([10, 0xc6, 0x00, 0xc0, 0x00, 0x00, ...new Uint8Array(1)])); // claims 12 MiB, has 1 byte
      const big = new Uint8Array(12 * 1024 * 1024 + 5);
      big.set([10, 0xc6, 0x00, 0xc0, 0x00, 0x00]); // one byte string of 12 MiB: a signed message with one field
      s5.last.socket.send(big);
      await sleep(600);
    });
    expect(seen).toEqual([]);
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024); // was about 400 MiB
    await stillWorks(s5, c, 8);
  });
});

describe("records of where a blob can be fetched", () => {
  const where = (url: string, node = 1) => ({ nodePubKey: new Uint8Array(33).fill(node), type: 3, parts: [url], expiry: 0 });
  const key = (n: number) => { const h = new Uint8Array(33); h[0] = 0x1e; new DataView(h.buffer).setUint32(1, n); return h; };
  const kept = (p2p: any, n: number): string[] => {
    for (const [, list] of p2p.blobLocations) void list;
    const { base64UrlNoPaddingEncode } = requireBase64;
    return (p2p.blobLocations.get(base64UrlNoPaddingEncode(key(n))) ?? []).map((l: any) => l.parts[0]);
  };
  let requireBase64: typeof import("../../src/util/base64.js");
  async function lonely() {
    requireBase64 = await import("../../src/util/base64.js");
    const c = await client([]);
    open.unshift(c.p2p);
    return c.p2p as any;
  }

  test("the same record sent again is kept once", async () => {
    const p2p = await lonely();
    for (let i = 0; i < 6; i++) p2p.addStorageLocation(key(1), where("https://a.example/blob"));
    p2p.addStorageLocation(key(1), where("https://b.example/blob"));
    expect(kept(p2p, 1)).toEqual(["https://a.example/blob", "https://b.example/blob"]);
  });

  test("only web addresses are kept: nothing a fetch would read from the machine itself", async () => {
    const p2p = await lonely();
    const refused = ["file:///etc/passwd", "data:text/plain,abc", "javascript:alert(1)", "ftp://a.example/x", "blob:nodedata:1", "not a url", ""];
    for (const url of refused) p2p.addStorageLocation(key(2), where(url));
    p2p.addStorageLocation(key(2), { nodePubKey: new Uint8Array(33), type: 3, parts: [], expiry: 0 });
    p2p.addStorageLocation(key(2), where("https://a.example/blob"));
    p2p.addStorageLocation(key(2), where("http://b.example/blob"));
    expect(kept(p2p, 2)).toEqual(["https://a.example/blob", "http://b.example/blob"]);
  });

  test("one blob keeps a limited number of records, the newest", async () => {
    const p2p = await lonely();
    for (let i = 0; i < 200; i++) p2p.addStorageLocation(key(3), where(`https://n${i}.example/blob`, i));
    const urls = kept(p2p, 3);
    expect(urls.length).toBeLessThanOrEqual(32);
    expect(urls[urls.length - 1]).toBe("https://n199.example/blob");
  });

  test("the number of blobs remembered is limited, and what was told last is still there", async () => {
    const p2p = await lonely();
    for (let i = 0; i < 12000; i++) p2p.addStorageLocation(key(100 + i), where("https://a.example/blob"));
    expect(p2p.blobLocations.size).toBeLessThanOrEqual(10000);
    expect(kept(p2p, 100 + 11999)).toEqual(["https://a.example/blob"]);
    expect(kept(p2p, 100)).toEqual([]);
  });
});

describe("which record goes when a blob has too many", () => {
  const where = (url: string) => ({ nodePubKey: new Uint8Array(33).fill(1), type: 3, parts: [url], expiry: 0 });
  test("one that was told again just now is not the oldest", async () => {
    const c = await client([]);
    open.unshift(c.p2p);
    const p2p = c.p2p as any;
    const hash = new Uint8Array(33).fill(3);
    p2p.addStorageLocation(hash, where("https://real.example/blob"));
    for (let i = 0; i < 31; i++) p2p.addStorageLocation(hash, where(`https://other-${i}.example/blob`));
    p2p.addStorageLocation(hash, where("https://real.example/blob")); // told again
    p2p.addStorageLocation(hash, where("https://one-more.example/blob")); // the 33rd address
    const kept = [...p2p.blobLocations.values()].flat().map((l: any) => l.parts[0]);
    expect(kept).toHaveLength(32);
    expect(kept).toContain("https://real.example/blob");
    expect(kept).not.toContain("https://other-0.example/blob");
  });
});

describe("addresses inside the machine or its own network", () => {
  const where = (url: string) => ({ nodePubKey: new Uint8Array(33).fill(1), type: 3, parts: [url], expiry: 0 });
  const hash = new Uint8Array(33).fill(7);
  const inside = ["http://127.0.0.1:8080/admin", "http://localhost/x", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/x", "http://10.1.2.3/"];
  async function lonely() {
    const c = await client([]);
    open.unshift(c.p2p);
    return c.p2p as any;
  }
  const kept = (p2p: any) => [...p2p.blobLocations.values()].flat().map((l: any) => l.parts[0]);

  test("are not kept as places to fetch a blob from", async () => {
    const p2p = await lonely();
    for (const url of inside) p2p.addStorageLocation(hash, where(url));
    p2p.addStorageLocation(hash, where("https://portal.example/s5/blob/z"));
    expect(kept(p2p)).toEqual(["https://portal.example/s5/blob/z"]);
  });

  test("are kept when the app has allowed them", async () => {
    const p2p = await lonely();
    p2p.allowPrivateLocations = true;
    for (const url of inside) p2p.addStorageLocation(hash, where(url));
    expect(kept(p2p)).toEqual(inside);
    p2p.addStorageLocation(hash, where("file:///etc/passwd")); // still only web addresses
    expect(kept(p2p)).toEqual(inside);
  });

  test("S5.create passes the app's choice on, and the default is to refuse", async () => {
    const { S5 } = await import("../../src/s5.js");
    const { S5Node } = await import("../../src/node/node.js");
    const ready = vi.spyOn(S5Node.prototype, "ensureInitialized").mockResolvedValue(undefined as any);
    try {
      const a: any = await S5.create({ initialPeers: [] });
      const b: any = await S5.create({ initialPeers: [], allowPrivateDownloadAddresses: true } as any);
      open.unshift(a, b);
      expect(a.node.p2p.allowPrivateLocations).toBe(false);
      expect(b.node.p2p.allowPrivateLocations).toBe(true);
    } finally {
      ready.mockRestore();
    }
  });
});
