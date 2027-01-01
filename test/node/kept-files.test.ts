/**
 * Small files that were downloaded are kept by their hash (beta.64, D2). `s5_blob` was opened and never
 * used: every read of an unchanged file went to the network again.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { S5Node } from "../../src/node/node.js";
import { KeptFiles } from "../../src/node/kept-files.js";
import { IDBStore } from "../../src/kv/idb.js";
import { MemoryLevelStore } from "../../src/kv/memory_level.js";
import { base64UrlNoPaddingEncode } from "../../src/util/base64.js";
import { crypto, makeApi, rejection, sleep, uniqueHost } from "../identity/helpers/portal-harness.js";

let original: typeof globalThis.fetch;
beforeEach(() => { original = globalThis.fetch; });
afterEach(() => { globalThis.fetch = original; vi.restoreAllMocks(); });

const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7 + (i >> 8)) & 255);
const digestOf = (b: Uint8Array) => crypto.hashBlake3(b);
const dbName = () => "kept-" + Math.random();

async function nodeWith(contents: Uint8Array[], store: any) {
  const node = new S5Node(crypto);
  await node.init(async (name: string) => (name === "s5_blob" ? store : MemoryLevelStore.open()));
  const served: string[] = [];
  const at = new Map<string, Uint8Array>();
  for (const c of contents) {
    const key = base64UrlNoPaddingEncode(new Uint8Array([0x1f, ...(await digestOf(c))]));
    at.set("https://dl.example/" + key, c);
    node.p2p.blobLocations.set(key, [{ type: 3, parts: ["https://dl.example/" + key], expiry: 0, nodePubKey: new Uint8Array(33) }] as any);
  }
  (node.p2p as any).sendHashRequest = () => {};
  globalThis.fetch = (async (url: string) => {
    served.push(url);
    const c = at.get(url);
    return c ? { status: 200, arrayBuffer: async () => c.slice().buffer } : { status: 404 };
  }) as any;
  return { node, served };
}
const ref = async (c: Uint8Array) => new Uint8Array([0x1e, ...(await digestOf(c))]);

describe("kept files", () => {
  test("KF1 a second read asks nobody, and what it returns can be changed without harm", async () => {
    const c = bytes(700, 1);
    const { node, served } = await nodeWith([c], await MemoryLevelStore.open());
    const first = await node.downloadBlobAsBytes(await ref(c));
    first.fill(0);
    const second = await node.downloadBlobAsBytes(await ref(c));
    expect(second).toEqual(c);
    second.fill(0);
    expect(await node.downloadBlobAsBytes(await ref(c))).toEqual(c);
    expect(served).toHaveLength(1);
  });

  test("KF2 after a restart of the page it is still there (browser storage)", async () => {
    const name = dbName(); const c = bytes(700, 2);
    const a = await nodeWith([c], await IDBStore.open(name));
    await a.node.downloadBlobAsBytes(await ref(c));
    await sleep(30);
    const b = await nodeWith([], await IDBStore.open(name));
    expect(await b.node.downloadBlobAsBytes(await ref(c))).toEqual(c);
    expect(b.served).toHaveLength(0);
  });

  test("KF3 `bypassCache` and `cache: false` ask the network; `cache: false` keeps nothing", async () => {
    const c = bytes(700, 3), d = bytes(700, 4);
    const { node, served } = await nodeWith([c, d], await MemoryLevelStore.open());
    await node.downloadBlobAsBytes(await ref(c));
    await node.downloadBlobAsBytes(await ref(c), { bypassCache: true });
    await node.downloadBlobAsBytes(await ref(c), { cache: false });
    expect(served).toHaveLength(3);
    await node.downloadBlobAsBytes(await ref(d), { cache: false });
    await node.downloadBlobAsBytes(await ref(d));
    expect(served).toHaveLength(5);
  });

  test("KF4 what was changed on the device is not handed out", async () => {
    const store = await MemoryLevelStore.open(); const c = bytes(700, 5);
    const a = await nodeWith([c], store);
    await a.node.downloadBlobAsBytes(await ref(c));
    await sleep(20);
    const db = (store as any).db;
    for await (const [k, v] of db.iterator()) { const w = v.slice(); w[w.length - 1] ^= 1; await db.put(k, w); }
    const b = await nodeWith([c], store);
    expect(await b.node.downloadBlobAsBytes(await ref(c))).toEqual(c);
    expect(b.served).toHaveLength(1);
  });

  test("KF5 limits: a file over 32 KiB is not written to the device, one over 256 KiB not kept at all", async () => {
    const store = await MemoryLevelStore.open(); const put = vi.spyOn(store, "put");
    const middle = bytes(32769, 6), big = bytes(262145, 7), fits = bytes(32768, 8);
    const { node, served } = await nodeWith([middle, big, fits], store);
    for (const c of [middle, big, fits]) for (let i = 0; i < 2; i++) expect(await node.downloadBlobAsBytes(await ref(c))).toEqual(c);
    await sleep(20);
    expect(put).toHaveBeenCalledTimes(1);
    expect(served).toHaveLength(1 + 2 + 1);
  }, 30000); // hashing in JavaScript, on a busy machine

  test("KF6 memory has a limit, and the file used last stays longest", async () => {
    const kept = new KeptFiles(crypto, undefined);
    const files = Array.from({ length: 80 }, (_, i) => bytes(250000, i));
    const first = await digestOf(files[0]);
    for (const f of files) { kept.keep(await digestOf(f), f); await kept.find(first); }
    expect((kept as any).held).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(await kept.find(first)).toEqual(files[0]);
    expect(await kept.find(await digestOf(files[1]))).toBeUndefined();
    expect(await kept.find(await digestOf(files[79]))).toEqual(files[79]);
  }, 30000);

  test("KF7 the device has at most 4,096 places, whatever is stored", async () => {
    const keys = new Set<string>();
    const store = { put: async (k: Uint8Array) => { keys.add(k.join()); }, get: async () => undefined, contains: async () => false };
    const kept = new KeptFiles(crypto, store);
    for (let i = 0; i < 20000; i++) kept.keep(crypto.generateSecureRandomBytes(32), new Uint8Array(1));
    await sleep(20);
    expect(keys.size).toBeLessThanOrEqual(4096);
    expect(keys.size).toBeGreaterThan(3900);
  });

  test("KF8 two files with the same place: the later one is there, the earlier one is asked for again, never mixed up", async () => {
    const store = await MemoryLevelStore.open();
    const byPlace = new Map<string, Uint8Array>(); let pair: [Uint8Array, Uint8Array] | undefined;
    for (let i = 0; !pair; i++) {
      const c = bytes(40, i); c[0] = i & 255; c[1] = i >> 8;
      const d = await digestOf(c); const place = KeptFiles.place(d).join();
      const other = byPlace.get(place); if (other) pair = [other, c]; else byPlace.set(place, c);
    }
    const a = new KeptFiles(crypto, store);
    a.keep(await digestOf(pair[0]), pair[0]); await sleep(5); a.keep(await digestOf(pair[1]), pair[1]); await sleep(20);
    const b = new KeptFiles(crypto, store);
    expect(await b.find(await digestOf(pair[0]))).toBeUndefined();
    expect(await b.find(await digestOf(pair[1]))).toEqual(pair[1]);
  });

  test("KF9 a store that fails, throws or never answers is ignored", async () => {
    const c = bytes(700, 9);
    const broken = { put: () => { throw new Error("full"); }, get: () => Promise.reject(new Error("gone")), contains: async () => false };
    const hangs = { put: () => new Promise<void>(() => {}), get: () => new Promise<undefined>(() => {}), contains: async () => false };
    for (const store of [broken, hangs]) {
      const { node, served } = await nodeWith([c], store);
      expect(await node.downloadBlobAsBytes(await ref(c))).toEqual(c);
      expect(await node.downloadBlobAsBytes(await ref(c))).toEqual(c);
      expect(served).toHaveLength(1);
    }
  });

  test("KF10 after sign-out nothing is left, and a download that ends later leaves nothing either", async () => {
    const store = await MemoryLevelStore.open(); const c = bytes(700, 10), d = bytes(700, 11);
    const { node } = await nodeWith([c, d], store);
    await node.downloadBlobAsBytes(await ref(c));
    await sleep(20);
    const inner = globalThis.fetch;
    globalThis.fetch = (async (u: string) => { await sleep(60); return inner(u); }) as any;
    const late = node.downloadBlobAsBytes(await ref(d));
    await node.forgetDevice();
    await late;
    await sleep(20);
    const left = []; for await (const k of (store as any).db.keys()) left.push(k);
    expect(left).toHaveLength(0);
    expect((node as any).kept.held).toBe(0);
  });

  test("KF11 a write that was under way at sign-out does not stay", async () => {
    const real = await MemoryLevelStore.open(); let let_go = () => {};
    const gate = new Promise<void>((r) => { let_go = r; });
    const slow = { put: async (k: Uint8Array, v: Uint8Array) => { await gate; await real.put(k, v); }, get: (k: Uint8Array) => real.get(k), contains: (k: Uint8Array) => real.contains(k), clear: () => real.clear() };
    const kept = new KeptFiles(crypto, slow);
    const c = bytes(100, 12); kept.keep(await digestOf(c), c);
    const gone = kept.forget();
    let_go(); await gone; await sleep(10);
    const left = []; for await (const k of (real as any).db.keys()) left.push(k);
    expect(left).toHaveLength(0);
  });

  test("KF13 a store that was slow once is used again when it has answered", async () => {
    const real = await MemoryLevelStore.open(); const c = bytes(500, 14), d = await digestOf(c); let slow = true;
    const store = { put: (k: Uint8Array, v: Uint8Array) => real.put(k, v), contains: async () => false,
      get: async (k: Uint8Array) => { if (slow) { slow = false; await sleep(620); } return real.get(k); } };
    new KeptFiles(crypto, store).keep(d, c); await sleep(10);
    const kept = new KeptFiles(crypto, store);
    expect(await kept.find(d)).toBeUndefined();
    await sleep(200);
    expect(await kept.find(d)).toEqual(c);
  });

  test("KF14 a store without `clear` is emptied too, also of what an earlier start left", async () => {
    for (const canDelete of [true, false]) {
      const real = await MemoryLevelStore.open();
      const store: any = { put: (k: Uint8Array, v: Uint8Array) => real.put(k, v), get: (k: Uint8Array) => real.get(k), contains: (k: Uint8Array) => real.contains(k) };
      if (canDelete) store.delete = (k: Uint8Array) => real.delete(k);
      const c = bytes(300, 15); new KeptFiles(crypto, store).keep(await digestOf(c), c); await sleep(10);
      await new KeptFiles(crypto, store).forget();
      let content = 0, places = 0; for await (const v of (real as any).db.values()) { content += v.length; places++; }
      expect(content).toBe(0);
      if (canDelete) expect(places).toBe(0);
    }
  });

  test("KF12 a file the portal delivered is kept too, and a kept file comes before a remembered failure", async () => {
    const c = bytes(700, 13); const host = uniqueHost(); let asked = 0;
    const { node, served } = await nodeWith([], await MemoryLevelStore.open());
    (node as any).p2p.blobLocations.set(base64UrlNoPaddingEncode(new Uint8Array([0x1f, ...(await digestOf(c))])), [{ parts: ["https://dl.example/none"] }]);
    const api = await makeApi({ host, fetch: async () => { asked++; return new Response(c.slice()); }, node: node as any });
    (api as any).node = node;
    expect(await api.downloadBlobAsBytes(await ref(c))).toEqual(c);
    (api as any).blobCache.clear();
    expect(await api.downloadBlobAsBytes(await ref(c))).toEqual(c);
    expect(asked).toBe(1);
    expect(served).toHaveLength(1);
    expect(await node.downloadBlobAsBytes(await ref(c))).toEqual(c);
    expect(served).toHaveLength(1);
  });
});
