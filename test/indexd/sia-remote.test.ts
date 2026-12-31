import { describe, expect, test, vi } from "vitest";
import { SMALL_PROFILE } from "../../src/indexd/assumed.js";
import { PortError, S5IndexdEnvironmentError, isPortError, isS5IndexdEnvironmentError } from "../../src/indexd/errors.js";
import type { SiaConnector, SiaPort } from "../../src/indexd/port.js";
import { remoteConnector, serveConnector } from "../../src/indexd/sia-remote.js";
import { connectorInWorker } from "../../src/indexd/sia-start.js";
import { portContract } from "./contract/port-contract.js";
import { FakeIndexer, MiB } from "./helpers/fake-indexer.js";
import { behindWorker, line } from "./helpers/remote.js";
import { VirtualClock } from "./helpers/virtual-clock.js";

const app = { id: "ab".repeat(32), name: "n", description: "d", serviceUrl: "https://example.com" };
const fail = (p: Promise<unknown>) => p.then(() => undefined, (e) => e);
const key = new Uint8Array(32).fill(7);
/** A connector whose port has only what a test needs. */
const withPort = (port: Partial<SiaPort>, more: Partial<SiaConnector> = {}): SiaConnector => ({ checkPhrase() {}, connect: async () => port as SiaPort, requestApproval: async () => { throw new Error("unused"); }, ...more });

portContract("the fake, behind a worker", async () => {
  const clock = new VirtualClock(), indexer = new FakeIndexer(clock), user = indexer.user("u");
  const open = async (actor: string) => {
    const c = await behindWorker(indexer.connector({ actor, appId: "app1", user: () => user }));
    return (await (await (await c.requestApproval()).approved()).register("a b c d e f g h i j k l")).port;
  };
  const a = await clock.run(open("a"));
  return { a, b: await clock.run(open("b")), wait: (ms) => clock.advance(ms), run: (p) => clock.run(p) };
});

describe("the SDK in a worker (D1.5)", () => {
  test("connecting, refusing and the App Key come through; a phrase the SDK does not take is refused", async () => {
    const seen: any[] = [];
    const c = await behindWorker(withPort({}, {
      checkPhrase: (p) => { if (p !== "good") throw new Error("mnemonic error"); },
      connect: async (k) => { seen.push(k); return undefined; },
      requestApproval: async () => ({ url: "https://x.example/1", approved: async () => ({ register: async (p) => { seen.push(p); return { port: { account: async () => ({ maxBytes: 1, usedBytes: 2, remainingBytes: 3 }) } as any, appKey: key.slice() }; } }) }),
    }));
    await c.checkPhrase("good");
    expect(await fail(Promise.resolve(c.checkPhrase("bad")))).toBeDefined();
    expect(await c.connect(key)).toBeUndefined();
    const r = await c.requestApproval();
    expect(r.url).toBe("https://x.example/1");
    const { port, appKey } = await (await r.approved()).register("words");
    expect(appKey).toEqual(key);
    expect(await port.account()).toEqual({ maxBytes: 1, usedBytes: 2, remainingBytes: 3 });
    expect(seen).toEqual([key, "words"]);
    expect(key[0]).toBe(7); // still ours: copied, not handed over
  });

  test("failures keep their kind and text, whatever they were", async () => {
    const errors = [new PortError("app-full", "app storage limit exceeded"), new PortError("held", "451"), new Error("something odd at https://x.example/a?sv=1&ss=secret")];
    const c = await behindWorker(withPort({ account: async () => { throw errors.shift(); } }));
    const port = (await c.connect(key))!;
    const first = await fail(port.account());
    expect(isPortError(first, "app-full") && first.text).toBe("app storage limit exceeded");
    expect(isPortError(await fail(port.account()), "held")).toBe(true);
    const odd = await fail(port.account());
    expect(isPortError(odd, "unavailable") && odd.text).toBe("something odd at https://x.example/a");
  });

  test("data goes over in small pieces and only when it is wanted, so that the page never stands still; the caller keeps it", async () => {
    const l = line(), data = new Uint8Array(5 * MiB + 3).map((_, i) => i * 7);
    const whole = new Uint8Array(100 + data.length); whole.set(data, 100);
    let got: Uint8Array | undefined, begin!: () => void;
    const gate = new Promise<void>((r) => { begin = r; });
    const c = await behindWorker(withPort({ send: async (items) => { await gate; got = items[0].data; return [{ id: "o", size: got.length }]; } }), l);
    const port = (await c.connect(key))!;
    const sending = port.send([{ data: whole.subarray(100), metadata: new Uint8Array([1, 2]) }], SMALL_PROFILE);
    begin();
    expect((await sending).map((o) => [o.id, o.size])).toEqual([["o", data.length]]);
    expect(Buffer.from(got!).equals(data)).toBe(true);
    expect(whole.length).toBe(100 + data.length);
    const sizes = l.sent.map((m) => m.piece?.byteLength ?? 0);
    expect(Math.max(...sizes)).toBe(MiB);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(data.length);
  });

  test("pinning uses the object that was sent; giving up reaches the other side", async () => {
    const one = { id: "one", size: 1 }, two = { id: "two", size: 1 };
    const pinned: any[] = [];
    let stopped = false;
    const c = await behindWorker(withPort({
      send: async () => [one, two],
      pin: async (o) => { pinned.push(o); },
      read: (_id, signal) => new Promise((_, no) => signal!.addEventListener("abort", () => { stopped = true; no(new Error("cancelled")); })),
    }));
    const port = (await c.connect(key))!;
    const [, b] = await port.send([{ data: key, metadata: key }, { data: key, metadata: key }], SMALL_PROFILE);
    await port.pin(b);
    expect(pinned[0]).toBe(two);
    const stop = new AbortController();
    const reading = fail(port.read("x", stop.signal));
    await Promise.resolve();
    stop.abort();
    expect(isPortError(await reading)).toBe(true);
    expect(stopped).toBe(true);
  });

  test("closing ends the worker; what is still running fails instead of waiting for ever", async () => {
    const l = line();
    const c = await behindWorker(withPort({ account: () => new Promise(() => {}) }), l);
    const waiting = fail((await c.connect(key))!.account());
    c.close!();
    expect(isPortError(await waiting, "unavailable")).toBe(true);
    expect(l.closed()).toBe(true);
    expect(isPortError(await fail(c.connect(key)), "unavailable")).toBe(true);
  });

  test("what is wrong with the surroundings is told apart", async () => {
    const l = line();
    serveConnector(l.worker, async () => { throw new S5IndexdEnvironmentError("webtransport-unavailable"); });
    const e = await fail(remoteConnector(l.page, "https://i.example", app));
    expect(isS5IndexdEnvironmentError(e) && e.reason).toBe("webtransport-unavailable");
  });
});

describe("starting the worker", () => {
  class FakeWorker extends EventTarget {
    ended = false;
    posted: any[] = [];
    postMessage(m: any) { this.posted.push(m); }
    terminate() { this.ended = true; }
  }
  const start = (w: FakeWorker) => connectorInWorker("https://i.example", app, () => w as any);

  test("a worker that cannot be loaded, is forbidden or never answers: no connector, and nothing is left running", async () => {
    const w = new FakeWorker();
    const p = start(w);
    w.dispatchEvent(new Event("error"));
    expect(await p).toBeUndefined();
    expect(w.ended).toBe(true);
    expect(await connectorInWorker("https://i.example", app, () => { throw new Error("SecurityError"); })).toBeUndefined();
    vi.useFakeTimers();
    try {
      const silent = new FakeWorker(), q = start(silent);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await q).toBeUndefined();
      expect(silent.ended).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  test("a worker in which the SDK does not work is given up as well: the page tries itself, and its answer counts", async () => {
    const w = new FakeWorker();
    w.postMessage = (m: any) => { w.posted.push(m); queueMicrotask(() => w.dispatchEvent(new MessageEvent("message", { data: { n: m.n, bad: { reason: "sdk-version" } } }))); };
    const p = start(w);
    w.dispatchEvent(new MessageEvent("message", { data: { hello: 1 } }));
    expect(await p).toBeUndefined();
    expect(w.ended).toBe(true);
  });
  test("in Node there is no worker", async () => {
    expect(await connectorInWorker("https://i.example", app)).toBeUndefined();
  });
});
