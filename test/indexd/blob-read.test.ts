import { describe, expect, test } from "vitest";
import { isS5BlobNotFoundError, isS5BlobUnavailableError, isS5AbortError } from "../../src/identity/errors.js";
import { memoryStorage } from "../../src/indexd/local-store.js";
import { Blobs, type FileItem } from "../../src/indexd/blobs.js";
import { bytes, device, failure, hashOf, text, world } from "./helpers/core.js";

describe("reading blobs (D4.4)", () => {
  // T3.5
  test("what does not match its hash is never given out", async () => {
    const w = world();
    const d = await device(w, "laptop");
    await w.run(d.store(text("right")));
    for (const a of w.indexer.accounts.values()) for (const o of a.objects.values()) o.data = text("wrong");
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    expect(isS5BlobUnavailableError(await w.run(failure(d.blobs.read(hashOf(text("right"))))))).toBe(true);
    // Another object with the right bytes is used.
    await w.run(d.store(text("right")));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    expect(await w.run(d.blobs.read(hashOf(text("right"))))).toEqual(text("right"));
  });

  // T3.6
  test("moved to another object by another device: the read finds it there", async () => {
    const w = world();
    const d = await device(w, "laptop");
    const [old] = await w.run(d.store(text("moved")));
    await w.clock.advance(2000);
    await w.run(d.sync.settle());
    await w.run(d.store(text("moved")));
    await w.run(d.raw.remove(old));
    // Neither line is published yet (T3.16, the blob's part).
    expect(await w.run(d.blobs.read(hashOf(text("moved"))))).toEqual(text("moved"));
  });

  test("gone for good is said only after the second look", async () => {
    const w = world();
    const d = await device(w, "laptop");
    const [id] = await w.run(d.store(text("x")));
    await w.clock.advance(2000);
    await w.run(d.sync.settle());
    await w.run(d.raw.remove(id));
    const t = w.clock.time;
    expect(isS5BlobNotFoundError(await w.run(failure(d.blobs.read(hashOf(text("x"))))))).toBe(true);
    expect(w.clock.time - t).toBeGreaterThanOrEqual(5000);
  });

  // T3.8
  test("a request that never answers, and ignores being told to stop, ends in a typed failure", async () => {
    const w = world();
    const d = await device(w, "laptop");
    await w.run(d.store(text("x")));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    w.indexer.hook = ({ op, when }) => (op === "read" && when === "before" ? new Promise<void>(() => {}) : undefined);
    const t = w.clock.time;
    expect(isS5BlobUnavailableError(await w.run(failure(d.blobs.read(hashOf(text("x"))))))).toBe(true);
    expect(w.clock.time - t).toBeLessThanOrEqual(3 * 60_000);
    w.indexer.hook = ({ op }) => (op === "list" ? new Promise<void>(() => {}) : undefined);
    expect((await w.run(failure(d.sync.sync()))).kind).toBe("unavailable");
  });

  test("a caller can stop waiting; the others go on", async () => {
    const w = world();
    const d = await device(w, "laptop");
    await w.run(d.store(text("x")));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    w.indexer.hook = ({ op, when }) => (op === "read" && when === "before" ? gate : undefined);
    const stop = new AbortController();
    const one = failure(d.blobs.read(hashOf(text("x")), { signal: stop.signal }));
    const two = d.blobs.read(hashOf(text("x")));
    await w.clock.settle();
    stop.abort(new Error("enough"));
    expect(isS5AbortError(await w.run(one))).toBe(true);
    open();
    expect(await w.run(two)).toEqual(text("x"));
  });

  test("read once, it is on the device: also offline; the oldest leave when the cache is full, and never what is held", async () => {
    const w = world();
    const d = await device(w, "laptop", { cacheMax: 5000 });
    const files = [1, 2, 3, 4].map((i) => bytes(2000, i));
    await w.run(d.store(...files));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    const mine = await w.run(d.blobs.keep(bytes(4000, 9)));
    await d.state.transact((tx) => Blobs.hold(tx, mine, "folder|f:a", true));
    for (const f of files) { await w.run(d.blobs.read(hashOf(f))); await w.clock.advance(1000); }
    d.surroundings.isOnline = false;
    expect(await w.run(d.blobs.read(hashOf(files[3])))).toEqual(files[3]);
    expect(await w.run(d.blobs.read(hashOf(files[2])))).toEqual(files[2]);
    expect(await w.run(d.blobs.read(mine))).toEqual(bytes(4000, 9));
    expect(isS5BlobUnavailableError(await w.run(failure(d.blobs.read(hashOf(files[0])))))).toBe(true);
  });

  // T3.13, the blob's part
  test("an empty file is known without being stored anywhere (R2-17)", async () => {
    const w = world();
    const d = await device(w, "laptop");
    d.surroundings.isOnline = false;
    const h = await w.run(d.blobs.keep(new Uint8Array(0)));
    expect(h).toBe(hashOf(new Uint8Array(0)));
    expect(await w.run(d.blobs.read(h))).toEqual(new Uint8Array(0));
    expect(await d.state.all("file")).toEqual([]);
  });
});

describe("files that wait on the device (D5.2)", () => {
  const item = async (d: any, h: string): Promise<FileItem | undefined> => d.state.get("file", h);

  // T3.19, the second half
  test("a file nobody lists goes at once when its save is over, after an hour when its save never finished", async () => {
    const w = world();
    const storage = memoryStorage();
    const [a, b] = [await device(w, "laptop", { storage, tab: "A" }), await device(w, "laptop", { storage, tab: "B" })];
    const h = await w.run(a.blobs.keep(text("draft")));
    await w.run(b.blobs.keep(text("draft"))); // another tab is saving the same content
    await a.state.transact(async (tx) => { await Blobs.settleNote(tx, h, "A"); await Blobs.hold(tx, h, "k|f:x", true); });
    await a.state.transact(async (tx) => Blobs.release(tx, h, "k|f:x"));
    expect(await item(a, h)).toBeDefined(); // tab B still uses it
    expect(await a.state.bytes("data", h)).toEqual(text("draft"));
    await b.state.transact(async (tx) => { await Blobs.settleNote(tx, h, "B"); await Blobs.hold(tx, h, "k|f:y", true); });
    await b.state.transact(async (tx) => Blobs.release(tx, h, "k|f:y"));
    expect(await item(a, h)).toBeUndefined();
    expect(await a.state.bytes("data", h)).toBeUndefined();

    const left = await w.run(a.blobs.keep(text("never saved")));
    await w.run(a.blobs.tidy());
    expect(await item(a, left)).toBeDefined();
    await w.clock.advance(3600_000);
    await w.run(a.blobs.tidy());
    expect(await item(a, left)).toBeUndefined();
    expect(await a.state.bytes("data", left)).toBeUndefined();
  });

  test("the amount waiting counts each content once, and only what waits", async () => {
    const w = world();
    const d = await device(w, "laptop");
    const total = async () => (await d.state.get("meta", "totals"))?.waiting ?? { bytes: 0, files: 0 };
    const [x, y] = [await w.run(d.blobs.keep(bytes(100, 1))), await w.run(d.blobs.keep(bytes(50, 2)))];
    await d.state.transact(async (tx) => { await Blobs.hold(tx, x, "a|f:1", true); await Blobs.hold(tx, x, "a|f:2", true); await Blobs.hold(tx, y, "a#", false); });
    expect(await total()).toEqual({ bytes: 100, files: 1 });
    await d.state.transact(async (tx) => Blobs.hold(tx, x, "a|f:1", false)); // uploaded, not confirmed
    expect(await total()).toEqual({ bytes: 100, files: 1 });
    await d.state.transact(async (tx) => Blobs.hold(tx, x, "a|f:2", false));
    expect(await total()).toEqual({ bytes: 0, files: 0 });
    await d.state.transact(async (tx) => { await Blobs.hold(tx, y, "b|f:1", true); await Blobs.release(tx, y, "b|f:1"); });
    expect(await total()).toEqual({ bytes: 0, files: 0 });
  });
});
