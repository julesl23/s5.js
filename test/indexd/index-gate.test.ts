import { describe, expect, test } from "vitest";
import { isS5BlobNotFoundError, isS5BlobUnavailableError } from "../../src/identity/errors.js";
import { SMALL_PROFILE } from "../../src/indexd/assumed.js";
import { memoryStorage } from "../../src/indexd/local-store.js";
import { headOf } from "../../src/indexd/index-store.js";
import { bytes, device, failure, hashOf, KEY, text, world } from "./helpers/core.js";
import { pinEntry, makeEntry } from "./helpers/entries.js";

describe("the index must not lie (D4.3)", () => {
  // T3.2
  test("before the listing is complete a blob is unavailable, never 'not there'", async () => {
    const w = world();
    const d = await device(w, "laptop");
    const e = await w.run(failure(d.blobs.read(hashOf(text("x")))));
    expect(isS5BlobUnavailableError(e)).toBe(true);
    expect(e.retryable).toBe(true);
  });

  // T3.4, T3.15
  test("'not there' only after a second look; what is listed is returned at once", async () => {
    const w = world();
    const d = await device(w, "laptop");
    await w.run(d.store(text("there"), text("hidden")));
    await w.clock.advance(2000);
    w.indexer.repair(KEY); // both lines wait for a new place while the first full listing is made
    await w.run(d.sync.sync());
    expect(d.sync.settled).toBe(false);
    const started = w.clock.time;
    // Found at the second look, not reported missing at the first.
    expect(await w.run(d.blobs.read(hashOf(text("hidden"))))).toEqual(text("hidden"));
    expect(w.clock.time - started).toBeGreaterThanOrEqual(5000);
    const again = w.clock.time;
    expect(await w.run(d.blobs.read(hashOf(text("there"))))).toEqual(text("there"));
    expect(w.clock.time).toBe(again);
    const asked = w.clock.time;
    const [a, b] = await w.run(Promise.all([failure(d.blobs.read(hashOf(text("never")))), failure(d.blobs.read(hashOf(text("never"))))]));
    expect(isS5BlobNotFoundError(a) && isS5BlobNotFoundError(b)).toBe(true);
    expect(w.clock.time - asked).toBeGreaterThanOrEqual(5000);
    expect(w.clock.time - asked).toBeLessThan(8000); // both waited together
  });

  test("a failed look gives no negative answer, and neither does a long pause (D4.3 a, b)", async () => {
    const w = world();
    const d = await device(w, "laptop");
    await w.run(d.sync.settle());
    expect(d.sync.settled).toBe(true);
    d.surroundings.isOnline = false;
    expect(isS5BlobUnavailableError(await w.run(failure(d.blobs.read(hashOf(text("x"))))))).toBe(true);
    expect(d.sync.settled).toBe(false);
    d.surroundings.isOnline = true;
    await w.run(d.sync.sync());
    expect(d.sync.settled).toBe(true);
    await w.clock.advance(61_000);
    expect(d.sync.settled).toBe(false);
    await w.run(d.sync.sync());
    expect(d.sync.settled).toBe(false); // one look after a pause is the first of two
    await w.clock.advance(5000);
    await w.run(d.sync.sync());
    expect(d.sync.settled).toBe(true);
    // Opened again: the listing is complete, and two looks are needed all the same.
    const reopened = await device(w, "laptop", { storage: d.storage });
    expect(await reopened.sync.complete()).toBe(true);
    expect(reopened.sync.settled).toBe(false);
  });

  // T3.7
  test("a deleted object leaves the index", async () => {
    const w = world();
    const d = await device(w, "laptop");
    const [id] = await w.run(d.store(text("x")));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    expect(await d.state.all("blob")).toHaveLength(1);
    await w.run(d.raw.remove(id));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    expect(await d.state.all("blob")).toEqual([]);
    expect(await d.state.all("obj")).toEqual([]);
  });

  // T3.17
  test("the head of a key never goes back, also when its record is deleted before its copy is listed (D4.3 d)", async () => {
    const w = world();
    const d = await device(w, "laptop");
    const [r1, r2] = [await makeEntry(1), await makeEntry(2)];
    await w.run(pinEntry(d, r1));
    const id = await w.run(pinEntry(d, r2, r1));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    const head = async () => headOf(await d.state.get("key", r1.key), d.crypto);
    expect((await head())!.signed.id).toBe(r2.id);
    expect((await head())!.record!.o).toBe(id);
    await w.run(d.raw.remove(id));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    expect((await head())!.signed.id).toBe(r2.id);
    expect((await head())!.record).toBeUndefined();
    const copy = await w.run(pinEntry(d, r2, r1));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    expect((await head())!.record!.o).toBe(copy);
  });

  // T3.18
  test("a sync of several pages is taken in as one step (D4.3 e)", async () => {
    const w = world();
    const d = await device(w, "laptop");
    const [r1, r2] = [await makeEntry(1), await makeEntry(2)];
    const old = await w.run(pinEntry(d, r2, r1));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    // Delete line first, then 600 others, then the copy.
    await w.run(d.raw.remove(old));
    await w.clock.advance(2000);
    const many = await w.run(d.raw.send(Array.from({ length: 1100 }, (_, i) => ({ data: text(`f${i}`), metadata: text(`foreign ${i}`) })), SMALL_PROFILE));
    for (const o of many) await d.raw.pin(o);
    await w.clock.advance(2000);
    await w.run(pinEntry(d, r2, r1));
    await w.clock.advance(2000);
    const states = new Set<string>();
    let pages = 0;
    w.indexer.hook = async ({ op, when }) => {
      if (op !== "list" || when !== "after") return;
      pages++;
      const item = await d.state.get("key", r2.key);
      states.add(`${item.recs.length} ${(await d.state.all("obj")).length}`);
    };
    await w.run(d.sync.sync());
    expect(pages).toBe(3);
    expect([...states]).toEqual(["1 1"]); // nothing of the new pages while they came in
    expect((await d.state.get("key", r2.key)).recs).toHaveLength(1);
    expect(await d.state.all("obj")).toHaveLength(1101);
  });

  // T3.14
  test("two users of one browser profile never see each other's index (R2-18)", async () => {
    const w = world();
    const storage = memoryStorage();
    const anna = await device(w, "anna", { storage, seed: 1, appKey: KEY });
    const [x] = [text("anna's")];
    await w.run(anna.store(x));
    const ben = await device(w, "ben", { storage, seed: 1, appKey: "bb".repeat(32) }); // same storage, another account
    await w.run(ben.store(text("ben's old file")));
    await w.clock.advance(2000);
    await w.run(anna.sync.sync());
    await w.run(ben.sync.sync()); // begins at the beginning, not at anna's place
    expect(await ben.state.all("blob")).toHaveLength(1);
    expect(await w.run(ben.blobs.read(hashOf(text("ben's old file"))))).toEqual(text("ben's old file"));
    expect(isS5BlobNotFoundError(await w.run(failure(ben.blobs.read(hashOf(x)))))).toBe(true);
  });

  test("records with a wrong signature are never believed; foreign and newer objects are only counted", async () => {
    const w = world();
    const d = await device(w, "laptop");
    const good = await makeEntry(1), bad = await makeEntry(9);
    bad.bytes[bad.bytes.length - 1] ^= 1;
    await w.run(pinEntry(d, good));
    await w.run(pinEntry(d, bad));
    const os = await w.run(d.raw.send([{ data: bytes(1), metadata: text("theirs") }, { data: bytes(1), metadata: new Uint8Array([...text("S5JS"), 2, 1, 5]) }], SMALL_PROFILE));
    for (const o of os) await w.run(d.raw.pin(o));
    await w.clock.advance(2000);
    await w.run(d.sync.sync());
    expect(headOf(await d.state.get("key", good.key), d.crypto)!.signed.entry.revision).toBe(1);
    expect(await d.state.get("meta", "newer")).toEqual([os[1].id]);
    expect((await d.state.all<any>("obj")).map(([, o]) => o.k).sort()).toEqual(["f", "n", "r", "x"]);
  });
});
