/**
 * Connections that die without a word (beta.61). See docs/development/IMPLEMENTATION_LIVE_CONNECTIONS.md.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { createRegistryEntry } from "../../src/registry/entry.js";
import { FAST, Peer, client, crypto, sleep, until } from "./s5-peer.js";

vi.setConfig({ testTimeout: 30000 });

let open: Array<{ close(): unknown }> = [];
async function peer(port?: number) { const p = await Peer.open(port); open.push(p); return p; }
async function connect(...a: Parameters<typeof client>) { const c = await client(...a); open.unshift(c.p2p); return c; }
const realWebSocket = (globalThis as any).WebSocket;
const realFetch = globalThis.fetch;
afterEach(async () => {
  for (const x of open) await x.close();
  open = [];
  (globalThis as any).WebSocket = realWebSocket;
  globalThis.fetch = realFetch;
});
const keyOf = (n: number) => crypto.newKeyPairEd25519(new Uint8Array(32).fill(n));
const entry = async (key: number, revision: number, tag = revision) => createRegistryEntry(await keyOf(key), new Uint8Array([tag]), revision, crypto);

describe("finding out", () => {
  test("T1 a peer that falls silent is replaced by a new connection, and listeners are told", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    await sleep(30);
    c.events.length = 0;
    s5.last.silent = true;
    await until(() => s5.connections.length === 2 && c.p2p.isConnectedToNetwork);
    expect(c.events).toEqual(["disconnected", "connected"]);
    await sleep(50);
    expect(s5.alive).toBe(1); // the dead one was closed
    expect(c.p2p.peers.size).toBe(1);
  });

  test("T1 a question asked after a quiet time checks at once, not after the idle time", async () => {
    const s5 = await peer();
    const c = await connect([s5], { idleMs: 60000 });
    await sleep(250);
    s5.last.silent = true;
    await sleep(100);
    expect(s5.connections).toHaveLength(1);
    c.p2p.sendHashRequest(new Uint8Array(33).fill(1), [3, 5]);
    await until(() => s5.connections.length === 2, 400);
  });

  test("T2 a slow peer that still says something is not dead, and an idle one costs one greeting per idle time", async () => {
    const s5 = await peer();
    s5.answerDelayMs = 60;
    const c = await connect([s5], { idleMs: 200 });
    await sleep(1500);
    expect(s5.connections).toHaveLength(1);
    expect(s5.last.greetings).toBeGreaterThan(3);
    expect(s5.last.greetings).toBeLessThan(10);
    expect(c.p2p.isConnectedToNetwork).toBe(true);
  });

  test("T2 a peer busy with other answers is not dead, though it answers the check too late", async () => {
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    const s5 = await peer();
    const c = await connect([s5], { idleMs: 60000 });
    await sleep(250);
    const news = serializeRegistryEntry(await entry(3, 1));
    s5.answerDelayMs = 250; // a check has 80 ms
    c.p2p.sendHashRequest(new Uint8Array(33).fill(1), [3, 5]);
    for (let i = 0; i < 15; i++) { await sleep(20); s5.last.socket.send(news); }
    await sleep(100);
    expect(s5.connections).toHaveLength(1);
    expect(c.p2p.isConnectedToNetwork).toBe(true);
  });

  test("T2 a check whose timer comes much too late (the device slept) starts anew", async () => {
    const s5 = await peer();
    const c = await connect([s5], { idleMs: 60000 });
    await sleep(250);
    s5.answerDelayMs = 125; // the answer waits until the network is back, a moment after the device woke
    c.p2p.sendHashRequest(new Uint8Array(33).fill(1), [3, 5]);
    await sleep(5);
    const real = Date.now;
    let ahead = 0;
    Date.now = () => real() + ahead;
    try {
      ahead = 3600_000;
      await sleep(300);
    } finally {
      Date.now = real;
    }
    expect(s5.connections).toHaveLength(1);
    expect(c.p2p.isConnectedToNetwork).toBe(true);
  });

  test("T3 a peer that greets and then says nothing is opened again with growing pauses, and proves nothing", async () => {
    const s5 = await peer();
    s5.answersSecondGreeting = false;
    const c = await connect([s5], { retryMs: 50, maxRetryMs: 5000 });
    await expect(c.registry.get(new Uint8Array(33).fill(2), { requireAnswer: true })).rejects.toMatchObject({ retryable: true });
    await sleep(1500);
    expect(s5.connections.length).toBeGreaterThan(2);
    expect(s5.connections.length).toBeLessThan(10);
  });

  test("T3 a peer too busy to answer in time gets one greeting at a time, however many reads there are, and proves nothing", async () => {
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    const s5 = await peer();
    s5.answerDelayMs = 500; // a check has 88 ms
    const c = await connect([s5], { idleMs: 60000, openMs: 3000 });
    const news = serializeRegistryEntry(await entry(3, 1));
    const talk = setInterval(() => s5.connections.forEach((x) => x.socket.send(news)), 10);
    try {
      const reads = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => c.registry.get(new Uint8Array(33).fill(100 + i), { requireAnswer: true })));
      expect(reads.filter((r) => r.status === "fulfilled")).toHaveLength(0); // none is "absent"
      await sleep(200);
      const before = s5.last.greetings;
      await sleep(900);
      expect(s5.last.greetings - before).toBeLessThan(14); // about ten answer times
      expect(s5.connections).toHaveLength(1);
    } finally {
      clearInterval(talk);
    }
  });

  test("T3 a first connection that dies before the second greeting is answered is found out too", async () => {
    const s5 = await peer();
    s5.answersSecondGreeting = false;
    const c = await connect([s5]);
    s5.last.silent = true;
    s5.answersSecondGreeting = true;
    await until(() => s5.connections.length === 2 && c.p2p.isConnectedToNetwork, 1000);
  });

  test("T1 a peer that says something and then dies is found out as well", async () => {
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    const s5 = await peer();
    const c = await connect([s5], { idleMs: 60000 });
    await sleep(250);
    const news = serializeRegistryEntry(await entry(3, 1));
    s5.answerDelayMs = 60000;
    c.p2p.sendHashRequest(new Uint8Array(33).fill(1), [3, 5]);
    await sleep(30);
    s5.last.socket.send(news);
    s5.last.silent = true;
    s5.answerDelayMs = 0;
    await until(() => s5.connections.length === 2 && c.p2p.isConnectedToNetwork, 1000);
  });

  test("T3 a slow first answer is no proof of anything: the entry that comes late is not 'absent'", async () => {
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    const s5 = await peer();
    const e = await entry(1, 5);
    s5.registry.set(Buffer.from(e.pk).toString("hex"), serializeRegistryEntry(e));
    s5.busyAfterGreetingMs = 400;
    const c = await connect([s5], { answerMs: 3000 });
    (c.registry as any).delay = () => sleep(1); // the wait for an entry ends long before the peer gets to it
    const now = Date.now;
    let skip = 0;
    Date.now = () => now() + (skip += 50);
    const got = c.registry.get(e.pk, { requireAnswer: true });
    await sleep(100);
    Date.now = now;
    expect((await got)?.revision).toBe(5);
  });

  test("T14 in a hidden tab, where every timer is late, a dead connection is found out all the same", async () => {
    const s5 = await peer();
    const c = await connect([s5], { idleMs: 60000 });
    await sleep(250);
    s5.last.silent = true;
    // Every look comes 30 s late by the clock.
    const real = Date.now;
    const t0 = real();
    Date.now = () => t0 + (real() - t0) * 400;
    try {
      c.p2p.sendHashRequest(new Uint8Array(33).fill(1), [3, 5]);
      await until(() => !c.p2p.isConnectedToNetwork || s5.connections.length > 1, 200000);
    } finally {
      Date.now = real;
    }
    await until(() => s5.connections.length === 2);
  });

  test("T14 a page that was busy for a while does not take a living peer for dead", async () => {
    const s5 = await peer();
    const c = await connect([s5], { idleMs: 60000 });
    await sleep(250);
    for (const busyMs of [85, 95, 200]) {
      c.p2p.sendHashRequest(new Uint8Array(33).fill(1), [3, 5]);
      await sleep(0); // the greeting is out; its answer comes while the page is busy
      const end = performance.now() + busyMs;
      while (performance.now() < end);
      await sleep(220);
    }
    expect(s5.connections).toHaveLength(1);
  });
});

describe("opening again", () => {
  test("T4 pauses grow while the peer is away, and it is found when it is back", async () => {
    const first = await Peer.open();
    const { port } = first;
    const c = await connect([first]);
    await sleep(20);
    let attempts = 0;
    const Real = (globalThis as any).WebSocket;
    (globalThis as any).WebSocket = class extends Real { constructor(u: string) { super(u); attempts++; } };
    c.events.length = 0;
    await first.close();
    await sleep(1200);
    expect(attempts).toBeGreaterThan(4);
    expect(attempts).toBeLessThan(18); // 20, 40, 80, 160, then 200 ms, half of each random
    expect(c.events).toEqual(["disconnected"]); // attempts are not reported
    const again = await peer(port);
    await until(() => c.p2p.isConnectedToNetwork);
    expect(again.connections.length).toBeGreaterThan(0);
    expect(c.events).toEqual(["disconnected", "connected"]);
  });

  test("T4 a peer that accepts and hangs up at once does not get a storm", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    const accept = setInterval(() => s5.connections.forEach((x) => { if (x.greetings) x.socket.terminate(); }), 5);
    await sleep(1500);
    clearInterval(accept);
    expect(s5.connections.length).toBeLessThan(22);
    await until(() => c.p2p.isConnectedToNetwork);
  });

  test("T4 a connection that is accepted but never greeted back is given up and tried again", async () => {
    const s5 = await peer();
    s5.mute = true;
    const c = await connect([]);
    c.p2p.connectToNode(s5.uri);
    await sleep(150);
    expect(s5.connections).toHaveLength(1);
    s5.mute = false;
    await until(() => c.p2p.isConnectedToNetwork, 1500);
    expect(s5.connections).toHaveLength(2);
  });

  test("T5 after close() nothing is opened or sent any more", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    c.p2p.close();
    expect(c.p2p.getConnectionStatus()).toBe("disconnected");
    c.p2p.connectToNode(s5.uri);
    await sleep(500);
    expect(s5.connections).toHaveLength(1);
    expect(s5.alive).toBe(0);
    // Also while it waits for its next attempt.
    const d = await connect([s5]);
    s5.last.socket.terminate();
    await until(() => !d.p2p.isConnectedToNetwork);
    d.p2p.close();
    await sleep(300);
    expect(s5.connections).toHaveLength(2);
  });

  test("T5 no timer keeps a process alive", async () => {
    const s5 = await Peer.open();
    const timers = () => (process as any).getActiveResourcesInfo().filter((x: string) => x === "Timeout").length;
    const before = timers();
    const c = await connect([s5]);
    c.p2p.sendHashRequest(new Uint8Array(33).fill(1), [3, 5]);
    await c.registry.put(await entry(1, 1), true);
    expect(timers()).toBe(before);
    await s5.close();
    await until(() => !c.p2p.isConnectedToNetwork);
    expect(timers()).toBe(before);
  });

  test("T11 reconnect() still opens new connections at once, and does not lead to two", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    await c.p2p.reconnect();
    await sleep(400);
    expect(s5.connections).toHaveLength(2);
    expect(s5.alive).toBe(1);
    // The example in API.md: an app that reconnects by itself, together with this.
    c.p2p.onConnectionChange((s) => { if (s === "disconnected") c.p2p.reconnect().catch(() => {}); });
    s5.last.socket.terminate();
    await sleep(500);
    expect(s5.alive).toBe(1);
    expect(s5.connections).toHaveLength(3);
  });

  test("T15 with that example the pauses still grow, and `online` does not lead to a second connection", async () => {
    const target = new EventTarget();
    vi.stubGlobal("addEventListener", target.addEventListener.bind(target));
    vi.stubGlobal("removeEventListener", target.removeEventListener.bind(target));
    try {
      const s5 = await peer();
      const c = await connect([s5], { retryMs: 100, maxRetryMs: 5000 });
      c.p2p.onConnectionChange((s) => { if (s === "disconnected") c.p2p.reconnect().catch(() => {}); });
      const since = new Map<unknown, number>();
      const hangUp = setInterval(() => s5.connections.forEach((x) => { // each lives 150 ms
        if (!x.greetings) return;
        if (!since.has(x)) since.set(x, Date.now());
        else if (Date.now() - since.get(x)! > 150) x.socket.terminate();
      }), 5);
      await sleep(2500);
      clearInterval(hangUp);
      expect(s5.connections.length).toBeLessThan(8); // pauses of 100, 200, 400, 800 ms, half of each random
      await until(() => c.p2p.isConnectedToNetwork);
      target.dispatchEvent(new Event("online"));
      s5.last.socket.terminate();
      await until(() => c.p2p.isConnectedToNetwork && s5.alive === 1);
      target.dispatchEvent(new Event("online"));
      await sleep(400);
      expect(s5.alive).toBe(1);
      c.p2p.close();
      await sleep(50);
      expect(s5.alive).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("T15 a listener may close or reconnect while it is told of a loss", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    c.p2p.onConnectionChange((s) => { if (s === "disconnected") c.p2p.close(); });
    s5.last.socket.terminate();
    await sleep(300);
    expect(s5.connections).toHaveLength(1);
  });

  test("T15 close() ends a reconnect() that is waiting", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    s5.mute = true;
    const waiting = c.p2p.reconnect().catch((e) => String(e));
    await sleep(20);
    c.p2p.close();
    const t = Date.now();
    expect(await waiting).toMatch(/closed for good/);
    expect(Date.now() - t).toBeLessThan(500);
  });

  test("T12 every new connection has a key of its own", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    for (const n of [2, 3]) {
      s5.last.socket.terminate();
      await until(() => s5.connections.length === n && c.p2p.isConnectedToNetwork);
    }
    expect(new Set(s5.connections.map((x) => x.id)).size).toBe(3);
  });

  test("T13 when the browser is online again, it does not wait for its next attempt", async () => {
    const target = new EventTarget();
    vi.stubGlobal("addEventListener", target.addEventListener.bind(target));
    vi.stubGlobal("removeEventListener", target.removeEventListener.bind(target));
    try {
      const s5 = await peer();
      const c = await connect([s5], { retryMs: 60000, maxRetryMs: 60000, idleMs: 60000 });
      await sleep(30);
      s5.last.socket.terminate();
      await until(() => !c.p2p.isConnectedToNetwork);
      target.dispatchEvent(new Event("online"));
      await until(() => c.p2p.isConnectedToNetwork, 500);
      // Still "open", but the network has changed underneath: checked at once.
      await sleep(150);
      s5.last.silent = true;
      target.dispatchEvent(new Event("online"));
      await until(() => !c.p2p.isConnectedToNetwork, 500);
      c.p2p.close();
      target.dispatchEvent(new Event("online"));
      await sleep(50);
      expect(s5.connections).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("nothing is lost on the way", () => {
  test("T6 a registry question asked into the dead connection is answered over the new one", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    const e = await entry(1, 5);
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    s5.registry.set(Buffer.from(e.pk).toString("hex"), serializeRegistryEntry(e));
    await sleep(250);
    s5.last.silent = true;
    expect((await c.registry.get(e.pk, { requireAnswer: true }))?.revision).toBe(5);
    expect(s5.connections).toHaveLength(2);
  });

  test("T7 a save sent into a dead connection arrives over the new one: the newest of each key, once", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    await sleep(30);
    s5.last.silent = true;
    await c.registry.put(await entry(1, 1), true);
    await c.registry.put(await entry(1, 2), true);
    await c.registry.put(await entry(2, 7), true);
    await until(() => s5.received.length >= 2);
    expect(s5.received.map((r) => r.revision).sort()).toEqual([2, 7]);
    // Confirmed now: not sent again with the next connection.
    await sleep(150);
    s5.last.socket.terminate();
    await until(() => s5.connections.length === 3 && c.p2p.isConnectedToNetwork);
    await sleep(100);
    expect(s5.received).toHaveLength(2);
  });

  test("T7 a save made while no peer is connected is published when one is", async () => {
    const s5 = await peer();
    const c = await connect([]);
    await c.registry.put(await entry(1, 3), true);
    c.p2p.connectToNode(s5.uri);
    await until(() => s5.received.length === 1);
    expect(s5.received[0].revision).toBe(3);
  });

  test("T8 absent only if a peer has handled the question; otherwise unavailable, and retryable", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    const pk = (await entry(9, 1)).pk;
    expect(await c.registry.get(pk, { requireAnswer: true })).toBeUndefined();

    // Fell silent a moment ago, so nothing has noticed yet; and it does not come back.
    s5.last.silent = true;
    s5.mute = true;
    const other = (await entry(8, 1)).pk;
    await expect(c.registry.get(other, { requireAnswer: true })).rejects.toMatchObject({ code: "S5_REGISTRY_UNAVAILABLE", retryable: true });
    s5.mute = false;
    await until(() => c.p2p.isConnectedToNetwork);
    expect(await c.registry.get(other, { requireAnswer: true })).toBeUndefined();
  });

  test("T8 the question is asked again before each proof, however long ago it was asked", async () => {
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    const s5 = await peer();
    const c = await connect([s5], { askAgainMs: 1, comebackMs: 2000 });
    await sleep(30);
    const keys = await Promise.all(Array.from({ length: 40 }, (_, i) => entry(20 + i, 1)));
    for (const e of keys) s5.registry.set(Buffer.from(e.pk).toString("hex"), serializeRegistryEntry(e));
    s5.last.silent = true;
    // "Try again" is an answer too, on a machine that is busy; "absent" would be wrong.
    const got = await Promise.allSettled(keys.map((e) => c.registry.get(e.pk, { requireAnswer: true })));
    expect(got.filter((r) => r.status === "fulfilled" && r.value === undefined)).toHaveLength(0);
    expect(got.filter((r) => r.status === "fulfilled").length).toBeGreaterThan(20);
  });

  test("T8 a read right after a loss waits for the connection to come back", async () => {
    const s5 = await peer();
    const c = await connect([s5], { comebackMs: 1000, retryMs: 100 });
    s5.last.socket.terminate();
    await until(() => !c.p2p.isConnectedToNetwork);
    expect(await c.registry.get((await entry(9, 1)).pk, { requireAnswer: true })).toBeUndefined();
    // Long offline: an answer at once, as before.
    c.p2p.close();
    await sleep(1000);
    const t = Date.now();
    await expect(c.registry.get((await entry(8, 1)).pk, { requireAnswer: true })).rejects.toMatchObject({ retryable: true });
    expect(Date.now() - t).toBeLessThan(200);
  });

  test("T8 many reads at once after a quiet time send one greeting", async () => {
    const s5 = await peer();
    const c = await connect([s5], { idleMs: 60000 });
    for (let i = 0; i < 30; i++) await c.registry.put(await entry(60 + i, 1), true);
    (c.registry as any).recentWrites.clear();
    await sleep(400);
    const before = s5.last.greetings;
    await Promise.all(Array.from({ length: 30 }, async (_, i) => c.registry.get((await entry(60 + i, 1)).pk)));
    expect(s5.last.greetings - before).toBe(1);
  });

  test("T7 with two peers each of them gets a save, also the one that was away", async () => {
    const [a, b] = [await peer(), await peer()];
    const c = await connect([a, b]);
    await until(() => a.connections.length === 1 && b.last?.greetings >= 2);
    b.last.silent = true;
    await c.registry.put(await entry(1, 1), true);
    await until(() => a.received.length === 1);
    await sleep(60); // a has confirmed it
    await until(() => b.received.length === 1);
    await sleep(100);
    expect((c.p2p as any).unconfirmed.size).toBe(0);
    expect([a.received.length, b.received.length]).toEqual([1, 1]);
  });

  test("T7 a peer that has a save already does not get it again while another one is still away", async () => {
    const [a, b] = [await peer(), await peer()];
    const c = await connect([a, b]);
    await until(() => b.last?.greetings >= 2 && a.last.greetings >= 2);
    b.mute = true;
    b.last.socket.terminate();
    await c.registry.put(await entry(1, 1), true);
    await until(() => a.received.length === 1);
    await sleep(100);
    a.last.socket.terminate();
    await until(() => a.connections.length === 2 && c.p2p.isConnectedToNetwork);
    await sleep(100);
    expect(a.received).toHaveLength(1);
    b.mute = false;
    await until(() => b.received.length === 1);
  });

  test("T8 a connection that dies while the proof is awaited: once more on the next one", async () => {
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    const s5 = await peer();
    const c = await connect([s5], { staleMs: 60000, idleMs: 60000, answerMs: 800, askAgainMs: 1, comebackMs: 2000 });
    await sleep(30);
    (c.registry as any).delay = () => sleep(0);
    const e = await entry(1, 5);
    s5.registry.set(Buffer.from(e.pk).toString("hex"), serializeRegistryEntry(e));
    s5.last.silent = true; // nothing is stale: only the proof can find it out
    expect((await c.registry.get(e.pk, { requireAnswer: true }))?.revision).toBe(5);
    expect(s5.connections).toHaveLength(2);
  });

  test("T9 also what was just written here, and what another peer was asked for, is asked again", async () => {
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    const s5 = await peer();
    const c = await connect([s5]);
    await c.registry.put(await entry(1, 1), true);
    await sleep(60);
    const newer = await entry(1, 2);
    s5.registry.set(Buffer.from(newer.pk).toString("hex"), serializeRegistryEntry(newer));
    s5.last.socket.terminate();
    await until(() => s5.connections.length === 2 && c.p2p.isConnectedToNetwork);
    expect((await c.registry.get(newer.pk))?.revision).toBe(2);
  });

  test("T9 after a loss, what is stored here is not taken for current: news missed meanwhile is asked for", async () => {
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    const s5 = await peer();
    const c = await connect([s5], { askAgainMs: 5 });
    const old = await entry(1, 1);
    await c.registry.put(old); // from the network, not by this device
    (c.registry as any).recentWrites.clear();
    await c.registry.get(old.pk); // asked for: from now on news is expected
    (c.registry as any).recentWrites.clear();
    await sleep(250);
    const newer = await entry(1, 2);
    s5.registry.set(Buffer.from(newer.pk).toString("hex"), serializeRegistryEntry(newer));
    s5.last.silent = true; // the push never came, and nobody has noticed
    expect((await c.registry.get(old.pk))?.revision).toBe(2);
  });

  test("T9 a key somebody listens to is asked again after a loss, however long ago it was asked", async () => {
    const { serializeRegistryEntry } = await import("../../src/registry/entry.js");
    const s5 = await peer();
    const c = await connect([s5], { askAgainMs: 5 });
    const e = await entry(4, 6);
    const seen: number[] = [];
    c.registry.listen(e.pk).subscribe((x) => seen.push(x.revision));
    await sleep(20);
    s5.registry.set(Buffer.from(e.pk).toString("hex"), serializeRegistryEntry(e));
    s5.last.socket.terminate();
    await until(() => seen.length === 1);
    expect(seen).toEqual([6]);
  });
});

describe("reading blobs", () => {
  const bytes = new TextEncoder().encode("a blob");

  test("T10 after a silent loss the blob comes from the peer over the new connection", async () => {
    const s5 = await peer();
    const c = await connect([s5]);
    const hash = await s5.provide(bytes, "https://peer.example/blob");
    globalThis.fetch = (async () => ({ status: 200, arrayBuffer: async () => bytes.slice().buffer })) as any;
    await sleep(250);
    s5.last.silent = true;
    expect(await c.node.downloadBlobAsBytes(hash, { timeoutMs: 1500 })).toEqual(bytes);
  });

  test("T10 with no peer connected it is given up after the time the caller sets; without one it waits as before", async () => {
    const c = await connect([]);
    const hash = new Uint8Array([0x1f, ...(await crypto.hashBlake3(bytes))]);
    const t = Date.now();
    await expect(c.node.downloadBlobAsBytes(hash, { timeoutMs: 1000, offlineMs: 100 })).rejects.toThrow(/Blob not found: .*timeout/);
    expect(Date.now() - t).toBeLessThan(500);
    const u = Date.now();
    await expect(c.node.downloadBlobAsBytes(hash, { timeoutMs: 600 })).rejects.toThrow(/Blob not found/);
    expect(Date.now() - u).toBeGreaterThan(500);
  });

  test("T10 the portal layer sets 2 s", async () => {
    const { makeApi, uniqueHost } = await import("../identity/helpers/portal-harness.js");
    const seen: any[] = [];
    const api = await makeApi({ host: uniqueHost(), fetch: async () => new Response(""), node: { downloadBlobAsBytes: async (_h: any, o: any) => { seen.push(o); return bytes; } } as any });
    await api.downloadBlobAsBytes(new Uint8Array([0x1f, ...(await crypto.hashBlake3(bytes))]));
    expect(seen[0]).toMatchObject({ offlineMs: 2000 });
  });
});

test("the real times", async () => {
  const { P2P } = await import("../../src/node/p2p.js");
  const p2p = await P2P.create(crypto);
  expect(p2p.timing).toEqual({
    idleMs: 60000, staleMs: 20000, answerMs: 5000, tickMs: 15000, openMs: 15000, retryMs: 1000, maxRetryMs: 60000,
    maxRetryNeverMs: 300000, stableMs: 30000, askAgainMs: 10000, confirmMs: 1000, comebackMs: 3000,
  });
  expect(Object.keys(FAST).sort()).toEqual(Object.keys(p2p.timing).sort());
});
