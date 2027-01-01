/**
 * The first read of a key that is already on the device goes on when every peer asked has answered
 * (beta.64, D3). It waited 250 ms, for every folder on the way.
 */
import { afterEach, describe, expect, test } from "vitest";
import { createRegistryEntry, serializeRegistryEntry } from "../../src/registry/entry.js";
import { S5RegistryService } from "../../src/node/registry.js";
import { MemoryLevelStore } from "../../src/kv/memory_level.js";
import { makeP2PStub } from "../fs/helpers/registry-tabs.js";
import { Peer, client, crypto, sleep } from "./s5-peer.js";

const open: Array<{ close(): unknown }> = [];
afterEach(async () => { for (const o of open.splice(0)) await o.close(); });
async function peers(n: number) { const all = []; for (let i = 0; i < n; i++) { const p = await Peer.open(); all.push(p); open.push(p); } return all; }
const pair = () => crypto.newKeyPairEd25519(crypto.generateSecureRandomBytes(32));
const entry = (kp: any, revision: number) => createRegistryEntry(kp, new Uint8Array([0x5a, revision]), revision, crypto);
/** The entry is on the device, but was not written a moment ago by this tab. */
async function onDevice(c: Awaited<ReturnType<typeof client>>, e: any) {
  open.unshift({ close: () => c.p2p.close() });
  while (c.p2p.isConnectedToNetwork === false) await sleep(2);
  await (c.registry as any).db.put(e.pk, serializeRegistryEntry(e));
}
const connected = async (c: any, n: number) => { while ([...c.p2p.peers.values()].filter((p: any) => p.isConnected).length < n) await sleep(2); };
async function timed<T>(f: () => Promise<T>) { const t = performance.now(); const value = await f(); return { value, ms: performance.now() - t }; }
function answerLater(peer: Peer, pk: Uint8Array, e: any, ms: number) {
  const bytes = serializeRegistryEntry(e);
  for (const c of peer.connections) c.socket.on("message", (raw: Buffer) => { if (raw[0] === 13) setTimeout(() => c.socket.send(bytes), ms); });
}

describe("registry.get with an entry on the device", () => {
  test("RA1 the peer has the same entry: no wait for the rest of the 250 ms", async () => {
    const [p] = await peers(1); const c = await client([p]); const kp = await pair(); const e = await entry(kp, 5);
    await onDevice(c, e); p.registry.set(Buffer.from(e.pk).toString("hex"), serializeRegistryEntry(e));
    const r = await timed(() => c.registry.get(e.pk));
    expect(r.value?.revision).toBe(5);
    expect(r.ms).toBeLessThan(150);
  });

  test("RA2 the peer has a newer one: it is returned, and as soon", async () => {
    const [p] = await peers(1); const c = await client([p]); const kp = await pair();
    await onDevice(c, await entry(kp, 5)); const e6 = await entry(kp, 6);
    p.registry.set(Buffer.from(e6.pk).toString("hex"), serializeRegistryEntry(e6));
    const r = await timed(() => c.registry.get(e6.pk));
    expect(r.value?.revision).toBe(6);
    expect(r.ms).toBeLessThan(150);
  });

  test("RA3 of two peers the slower one has the newer entry: it is waited for", async () => {
    const [p, q] = await peers(2); const c = await client([p, q]); const kp = await pair(); const e5 = await entry(kp, 5);
    await onDevice(c, e5); await connected(c, 2);
    p.registry.set(Buffer.from(e5.pk).toString("hex"), serializeRegistryEntry(e5));
    answerLater(q, e5.pk, await entry(kp, 9), 120);
    const r = await timed(() => c.registry.get(e5.pk));
    expect(r.value?.revision).toBe(9);
    expect(r.ms).toBeGreaterThan(100);
    expect(r.ms).toBeLessThan(240);
  });

  test("RA4 a peer that does not know the key says nothing: 250 ms, as before", async () => {
    const [p] = await peers(1); const c = await client([p]); const e = await entry(await pair(), 5);
    await onDevice(c, e);
    const r = await timed(() => c.registry.get(e.pk));
    expect(r.value?.revision).toBe(5);
    expect(r.ms).toBeGreaterThan(230);
  });

  test("RA5 an entry with a wrong signature, and one for another key, are no answer", async () => {
    const [p] = await peers(1); const c = await client([p]); const kp = await pair(); const e = await entry(kp, 5);
    await onDevice(c, e);
    const forged = { ...(await entry(kp, 7)) }; forged.signature = forged.signature.slice(); forged.signature[0] ^= 1;
    answerLater(p, e.pk, forged, 0); answerLater(p, e.pk, await entry(await pair(), 8), 5);
    const r = await timed(() => c.registry.get(e.pk));
    expect(r.value?.revision).toBe(5);
    expect(r.ms).toBeGreaterThan(230);
  });

  test("RA6 the same peer answering twice does not stand for another one", async () => {
    const [p, q] = await peers(2); const c = await client([p, q]); const kp = await pair(); const e = await entry(kp, 5);
    await onDevice(c, e); await connected(c, 2);
    answerLater(p, e.pk, e, 0); answerLater(p, e.pk, e, 10);
    const r = await timed(() => c.registry.get(e.pk));
    expect(r.ms).toBeGreaterThan(230);
  });

  test("RA8 a second peer is still connecting and has the newer entry: it is waited for, and the next save is built on that", async () => {
    const [p, q] = await peers(2); const kp = await pair(); const e5 = await entry(kp, 5), e9 = await entry(kp, 9);
    const hex = Buffer.from(e5.pk).toString("hex");
    p.registry.set(hex, serializeRegistryEntry(e5)); q.registry.set(hex, serializeRegistryEntry(e9));
    q.answerDelayMs = 90;
    const c = await client([p, q], { openMs: 2000 });
    await onDevice(c, e5);
    expect([...c.p2p.peers.values()].filter((x: any) => x.isConnected)).toHaveLength(1);
    expect((await c.registry.get(e5.pk))?.revision).toBe(9);
  });

  test("RA9 an address that has never answered and has failed is not waited for", async () => {
    const [p] = await peers(1); const c = await client([p]); const e = await entry(await pair(), 5);
    await onDevice(c, e); p.registry.set(Buffer.from(e.pk).toString("hex"), serializeRegistryEntry(e));
    c.p2p.connectToNode("ws://localhost:1/s5/p2p");
    while (!((c.p2p as any).retries.get("ws://localhost:1/s5/p2p")?.failed > 0)) await sleep(2);
    expect((await timed(() => c.registry.get(e.pk))).ms).toBeLessThan(150);
  });

  test("RA10 a peer that was there and is lost may come back with news: 250 ms at most", async () => {
    const [p, q] = await peers(2); const c = await client([p, q], { retryMs: 120 }); const kp = await pair(); const e5 = await entry(kp, 5);
    await onDevice(c, e5); await connected(c, 2);
    const hex = Buffer.from(e5.pk).toString("hex");
    p.registry.set(hex, serializeRegistryEntry(e5)); q.registry.set(hex, serializeRegistryEntry(await entry(kp, 9)));
    q.last.socket.terminate();
    while ([...c.p2p.peers.values()].filter((x: any) => x.isConnected).length > 1) await sleep(1);
    expect((await c.registry.get(e5.pk))?.revision).toBe(9);
  });

  test("RA12 both addresses failed because there was no network yet: the slower one is waited for all the same", async () => {
    const [p, q] = await peers(2); const kp = await pair(); const e5 = await entry(kp, 5), e9 = await entry(kp, 9);
    const hex = Buffer.from(e5.pk).toString("hex"); const ports = [p.port, q.port];
    await p.close(); await q.close();
    const c = await client([], { retryMs: 60000, openMs: 2000 });
    for (const port of ports) c.p2p.connectToNode(`ws://localhost:${port}/s5/p2p`);
    while (ports.some((port) => !((c.p2p as any).retries.get(`ws://localhost:${port}/s5/p2p`)?.failed > 0))) await sleep(2);
    const p2 = await Peer.open(ports[0]), q2 = await Peer.open(ports[1]); open.push(p2, q2);
    q2.answerDelayMs = 90;
    p2.registry.set(hex, serializeRegistryEntry(e5)); q2.registry.set(hex, serializeRegistryEntry(e9));
    (c.p2p as any).networkChanged();
    await onDevice(c, e5);
    expect([...c.p2p.peers.values()].filter((x: any) => x.isConnected)).toHaveLength(1);
    expect((await c.registry.get(e5.pk))?.revision).toBe(9);
  });

  test("RA13 who counts as expected: a failure without any network says nothing; with another peer there it does, until the network changes", async () => {
    const dead = "ws://localhost:1/s5/p2p"; const c = await client([], { retryMs: 30, maxRetryNeverMs: 60 }); open.push({ close: () => c.p2p.close() });
    const failures = () => (c.p2p as any).retries.get(dead)?.failed ?? 0;
    c.p2p.connectToNode(dead);
    while (failures() < 2) await sleep(2);
    expect(c.p2p.expected()).toEqual([dead]);
    const [p] = await peers(1); c.p2p.connectToNode(p.uri); await connected(c, 1);
    const before = failures(); while (failures() === before) await sleep(2);
    expect(c.p2p.expected()).toEqual([p.uri]);
    (c.p2p as any).networkChanged();
    expect(c.p2p.expected()).toContain(dead);
  });

  test("RA11 a peer that connects while a read waits is waited for too, also one that had only failed before", async () => {
    const kp = await pair(); const e5 = await entry(kp, 5), e9 = await entry(kp, 9);
    const p2p = { ...makeP2PStub(1), expected: () => ["a"] };
    const registry = new S5RegistryService(p2p as any, await MemoryLevelStore.open());
    await (registry as any).db.put(e5.pk, serializeRegistryEntry(e5));
    const read = registry.get(e5.pk);
    await sleep(10);
    registry.connectionOpened("b");
    await registry.putFromPeer(e5, "a");
    await sleep(40);
    await registry.putFromPeer(e9, "b");
    expect((await read)?.revision).toBe(9);
  });

  test("RA7 nothing is left behind for keys that were asked about", async () => {
    const [p] = await peers(1); const c = await client([p]);
    for (let i = 0; i < 3; i++) { const e = await entry(await pair(), 1); await onDevice(c, e); await c.registry.get(e.pk); }
    expect((c.registry as any).waitingFor.size).toBe(0);
  });
});
