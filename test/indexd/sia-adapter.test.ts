import { describe, expect, test } from "vitest";
import { isS5IndexdEnvironmentError, isPortError } from "../../src/indexd/errors.js";
import { loadSdk, siaConnector } from "../../src/indexd/sia-adapter.js";

const app = { id: "ab".repeat(32), name: "n", description: "d", serviceUrl: "https://example.com" };
const reasonOf = (p: Promise<unknown>) => p.then(() => "loaded", (e) => (isS5IndexdEnvironmentError(e) ? e.reason : `another error: ${e}`));

/** The surface of the SDK's Node build, as far as it is used. */
function fakeSdk(overrides: Record<string, unknown> = {}) {
  class Sdk {
    uploadPacked() {} pinObject() {} deleteObject() {} object() {} download() {} objectEvents() {} objectEventSummaries() {} pruneSlabs() {} account() {}
  }
  return { initSia: async () => {}, Builder: class {}, AppKey: class { constructor(readonly key: Uint8Array) {} }, PinnedObject: class {}, Sdk, validateRecoveryPhrase() {}, ...overrides } as any;
}

describe("the one file that knows the Sia SDK", () => {
  // T1.2
  test("not installed, wrong version, no version for this system: told apart", async () => {
    expect(await reasonOf(loadSdk(async () => { throw Object.assign(new Error("Cannot find package '@siafoundation/sia-storage'"), { code: "ERR_MODULE_NOT_FOUND" }); }))).toBe("sdk-missing");
    expect(await reasonOf(loadSdk(async () => { throw new Error("@siafoundation/sia-storage: could not load the native addon for linux-x64 from @siafoundation/sia-storage-linux-x64-gnu: undefined symbol: __isoc23_sscanf"); }))).toBe("platform");
    expect(await reasonOf(loadSdk(async () => { throw new Error("@siafoundation/sia-storage: no native addon is published for linux-ia32. Use the browser/WASM build."); }))).toBe("platform");
    expect(await reasonOf(loadSdk(async () => ({ initSia() {}, Builder: class {} })))).toBe("sdk-version");
    expect(await reasonOf(loadSdk(async () => fakeSdk({ Sdk: class { uploadPacked() {} } })))).toBe("sdk-version");
    expect(await reasonOf(loadSdk(async () => fakeSdk()))).toBe("loaded");
    expect(await reasonOf(loadSdk(async () => ({ default: fakeSdk() })))).toBe("loaded");
  });

  test("the installed SDK has the expected shape, or this system cannot load it", async () => {
    expect(["loaded", "platform"]).toContain(await reasonOf(loadSdk()));
  });

  test("evens out what differs between the builds: bigints, Buffers, null, dates; failures are recognised", async () => {
    const seen: any = {};
    const object = (id: string, size: bigint) => ({ id: () => id, size: () => size, updateMetadata: (m: Uint8Array) => { (seen.metadata ??= []).push(new Uint8Array(m)); } });
    class Sdk {
      uploadPacked(o: unknown) { seen.options = o; const items: Uint8Array[] = []; return { add: async (s: ReadableStream) => { const parts: Uint8Array[] = []; for await (const c of s as any) parts.push(c); items.push(new Uint8Array(Buffer.concat(parts))); }, finalize: async () => (seen.items = items).map((d, i) => object(`o${i}`, BigInt(d.length))), cancel() {} }; }
      async pinObject(o: any) { seen.pinned = o.id(); }
      async deleteObject() { throw new Error("app client error: indexd responded with an error: 404 Not Found: object not found"); }
      async object(id: string) { if (id === "none") throw new Error("app client error: indexd responded with an error: 404 Not Found: object not found"); return { id }; }
      download() { return new ReadableStream({ start(c) { c.enqueue(Buffer.from([1, 2])); c.enqueue(Buffer.from([3])); c.close(); } }); }
      async objectEvents() { return [{ id: "a", deleted: false, updatedAt: new Date(5000), object: { slabs: () => [{ encryptionKey: Buffer.from([255]), minShards: 3, length: 7 }] } }, { id: "b", deleted: true, updatedAt: new Date(6000), object: null }]; }
      async objectEventSummaries(cursor: unknown) { seen.cursor = cursor; return [{ id: "a", deleted: false, updatedAt: new Date(5000), object: { size: 9n, metadata: Buffer.from("hi"), createdAt: new Date(4000) } }, { id: "b", deleted: true, updatedAt: new Date(6000), object: null }]; }
      async pruneSlabs(d: unknown) { seen.prune = d; }
      async account() { return { maxPinnedData: 100n, pinnedData: 40n, remainingStorage: 60n }; }
    }
    const Builder = class { constructor(url: string, meta: any) { seen.url = url; seen.meta = meta; } async connected(k: any) { seen.key = k.key; return new Sdk(); } };
    const c = await siaConnector("https://indexer.example", app, async () => fakeSdk({ Sdk, Builder }));
    const port = (await c.connect(new Uint8Array(32).fill(1)))!;
    expect(seen.url).toBe("https://indexer.example");
    expect(Buffer.isBuffer(seen.meta.id) && seen.meta.id.toString("hex")).toBe(app.id);
    expect(Buffer.isBuffer(seen.key)).toBe(true);
    const line = { id: "a", at: 5000 };
    expect(await port.list({ id: "z", at: 1000 }, 10)).toEqual([{ ...line, deleted: false, object: { size: 9, metadata: new Uint8Array([104, 105]), createdAt: 4000 } }, { id: "b", at: 6000, deleted: true }]);
    expect(seen.cursor).toEqual({ id: "z", after: new Date(1000) });
    expect(await port.listSlabs(undefined, 10)).toEqual([{ ...line, slabs: [{ slab: "ff", length: 7, slabBytes: 12 * 1024 * 1024 }] }, { id: "b", at: 6000 }]);
    expect(await port.account()).toEqual({ maxBytes: 100, usedBytes: 40, remainingBytes: 60 });
    const big = new Uint8Array(3 * 1024 * 1024 + 5).fill(9);
    const sent = await port.send([{ data: big, metadata: new Uint8Array([1]) }, { data: new Uint8Array([4]), metadata: new Uint8Array([2]) }], { data: 3, parity: 9 });
    expect(sent.map((s) => [s.id, s.size])).toEqual([["o0", big.length], ["o1", 1]]);
    expect(Buffer.from(seen.items[0]).equals(big)).toBe(true);
    expect(seen.metadata).toEqual([new Uint8Array([1]), new Uint8Array([2])]);
    expect(seen.options).toEqual({ dataShards: 3, parityShards: 9 });
    await port.pin(sent[1]);
    expect(seen.pinned).toBe("o1");
    expect(await port.read("a")).toEqual(new Uint8Array([1, 2, 3]));
    expect(await port.exists("a")).toBe(true);
    expect(await port.exists("none")).toBe(false);
    expect(isPortError(await port.remove("a").catch((e) => e), "gone")).toBe(true);
    await port.prune();
    expect(seen.prune).toBeUndefined();
    await port.prune(7000);
    expect(seen.prune).toEqual(new Date(7000));
  });
});

describe("the browser build of the SDK (CR6, CR7)", () => {
  test("slabs are told apart by their keys, which are text there; it is freed only when no call uses it", async () => {
    let busy = 0, freed = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    class Sdk {
      uploadPacked() {} pinObject() {} deleteObject() {} object() {} download() {} objectEventSummaries() {} pruneSlabs() {}
      async objectEvents() { return ["a", "b"].map((id) => ({ id, deleted: false, updatedAt: new Date(5000), object: { slabs: () => [{ encryptionKey: `key of ${id}`, minShards: 3, length: 7 }] } })); }
      async account() { busy++; await gate; busy--; return { maxPinnedData: 1, pinnedData: 1, remainingStorage: 0 }; }
      free() { if (busy) throw new Error("attempted to take ownership of Rust value while it was borrowed"); freed++; }
    }
    const Builder = class { async connected() { return new Sdk(); } };
    const c = await siaConnector("https://indexer.example", app, async () => fakeSdk({ Sdk, Builder }));
    const port = (await c.connect(new Uint8Array(32).fill(1)))!;
    expect((await port.listSlabs(undefined, 10)).map((e) => e.slabs![0].slab)).toEqual(["key of a", "key of b"]);
    const running = port.account();
    port.close!();
    expect(freed).toBe(0);
    open();
    await running;
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(freed).toBe(1);
  });
});
