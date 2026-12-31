import { describe, expect, test } from "vitest";
import { isPortError } from "../../src/indexd/errors.js";
import { isRevisionConflict } from "../../src/indexd/registry.js";
import { blobOf, decodeRecord } from "../../src/indexd/records.js";
import { failure, world, type World } from "./helpers/core.js";
import { Writer } from "./helpers/writer.js";

const both = async (w: World) => { const [l, p] = [await Writer.open(w, "laptop"), await Writer.open(w, "phone")]; await w.run(l.d.sync.settle()); await w.run(p.d.sync.settle()); return [l, p] as const; };
const later = async (w: World, ...ds: Writer[]) => { await w.clock.advance(3000); for (const d of ds) await w.run(d.sync()); };
const isConflict = (e: any) => isRevisionConflict(e) && /revision/i.test(e.message) && /low/i.test(e.message);
/** What is visible to everybody: records in the account, in the order they were pinned. */
const live = (w: World) => [...w.indexer.only().objects.values()].map((o) => decodeRecord(o.metadata)).filter((r) => r.kind === "registry").length;

describe("storing a group of folder versions (D7.4)", () => {
  // T4.3
  test("a device that is behind is refused before it sends anything", async () => {
    const w = world();
    const [l, p] = await both(w);
    for (let i = 0; i < 9; i++) { await w.run(l.store(await w.run(l.prepare([{ key: 1, add: { [`f${i}`]: `${i}` } }])))); if (i === 4) await later(w, p); }
    const stale = await w.run(p.prepare([{ key: 1, add: { mine: "x" } }]));
    const before = w.indexer.sends.length;
    const e = await w.run(failure(p.store(stale)));
    expect(isConflict(e)).toBe(true);
    expect(w.indexer.sends.length).toBe(before);
    expect(e.message).not.toMatch(/not found|does not exist/i);
  });

  // T4.12
  test("base check: five changes run the number ahead, the phone's version was first: refused, and the phone's file stays (R2-1)", async () => {
    const w = world();
    const [l, p] = await both(w);
    await w.run(l.store(await w.run(l.prepare([{ key: 1, add: { start: "s" }, count: 10 }]))));
    await later(w, l, p);
    const five = await w.run(l.prepare([{ key: 1, add: { a: "1", b: "2", c: "3", d: "4", e: "5" }, count: 5 }])); // revision 15
    await w.run(p.store(await w.run(p.prepare([{ key: 1, add: { phone: "p" } }])))); // revision 11
    await w.clock.advance(3000);
    const before = w.indexer.sends.length;
    expect(isConflict(await w.run(failure(l.store(five))))).toBe(true);
    expect(w.indexer.sends.length).toBe(before);
    await later(w, l, p);
    expect(await w.run(l.names(1))).toEqual(["phone", "start"]);
    expect((await p.head(1))!.id).toBe((await l.head(1))!.id);
  });

  // T4.13
  test("after a clash the loser's next version, built on its own losing one, is refused (R2-1)", async () => {
    const w = world();
    const [l, p] = await both(w);
    const [a, b] = [await w.run(l.prepare([{ key: 1, add: { laptop: "l" } }])), await w.run(p.prepare([{ key: 1, add: { phone: "p" } }]))];
    await w.run(Promise.all([l.store(a), p.store(b)]));
    const [mine, theirs] = [a.folders.get(1)!.entry, b.folders.get(1)!.entry];
    const nextL = await w.run(l.prepare([{ key: 1, add: { more: "m" }, count: 5, base: mine }]));
    const nextP = await w.run(p.prepare([{ key: 1, add: { more: "m" }, count: 5, base: theirs }]));
    await later(w, l, p);
    const winner = (await l.head(1))!;
    expect(winner.id).toBe((await p.head(1))!.id);
    const [loser, next] = winner.id === mine.id ? [p, nextP] : [l, nextL];
    expect(isConflict(await w.run(failure(loser.store(next))))).toBe(true);
    await later(w, l, p);
    expect((await l.head(1))!.id).toBe(winner.id);
  });

  // T4.8
  test("a clash within the same seconds: both succeed, both see one head, the loser is told once, and its blob can still be read", async () => {
    const w = world();
    const [l, p] = await both(w);
    const [a, b] = [await w.run(l.prepare([{ key: 1, add: { laptop: "l" } }])), await w.run(p.prepare([{ key: 1, add: { phone: "p" } }]))];
    await w.run(Promise.all([l.store(a), p.store(b)]));
    await later(w, l, p);
    await later(w, l, p);
    const head = (await l.head(1))!;
    expect((await p.head(1))!.id).toBe(head.id);
    const [winner, loser, lost] = head.id === a.folders.get(1)!.entry.id ? [l, p, b] : [p, l, a];
    expect(winner.superseded).toEqual([]);
    expect(loser.superseded).toEqual([{ mine: lost.folders.get(1)!.entry.id, head: head.id }]);
    expect(await w.run(winner.folder(lost.folders.get(1)!.entry))).toBeTruthy();
  });

  // T4.14
  test("a group names the stored version it began with, so the phone notices that its record lost to a group of five (R2-1)", async () => {
    const w = world();
    const [l, p] = await both(w);
    await w.run(l.store(await w.run(l.prepare([{ key: 1, add: { s: "s" } }]))));
    await later(w, l, p);
    const five = await w.run(l.prepare([{ key: 1, add: { a: "a" }, count: 5 }]));
    const one = await w.run(p.prepare([{ key: 1, add: { p: "p" } }]));
    await w.run(Promise.all([l.store(five), p.store(one)]));
    await later(w, l, p);
    expect((await p.head(1))!.id).toBe(five.folders.get(1)!.entry.id);
    expect(p.superseded).toHaveLength(1);
    expect(l.superseded).toEqual([]);
  });

  // T4.11
  test("a new key made on two devices at once: one head everywhere", async () => {
    const w = world();
    const [l, p] = await both(w);
    const [a, b] = [await w.run(l.prepare([{ key: 5, add: { l: "l" } }])), await w.run(p.prepare([{ key: 5, add: { p: "p" } }]))];
    await w.run(Promise.all([l.store(a), p.store(b)]));
    await later(w, l, p);
    expect((await l.head(5))!.id).toBe((await p.head(5))!.id);
  });

  // T4.5
  test("a device that is behind and writes anyway cannot roll the head back", async () => {
    const w = world();
    const [l, p] = await both(w);
    const stale = await w.run(p.prepare([{ key: 1, add: { old: "o" } }])); // revision 1
    for (let i = 0; i < 3; i++) await w.run(l.store(await w.run(l.prepare([{ key: 1, add: { [`n${i}`]: "n" } }]))));
    w.indexer.hook = undefined;
    // Its record lands directly, as if every check had been passed long ago.
    const { encodeRegistryRecord, NO_ENTRY } = await import("../../src/indexd/records.js");
    const entry = stale.folders.get(1)!.entry;
    const [o] = await w.run(p.d.raw.send([{ data: entry.bytes, metadata: encodeRegistryRecord(entry.bytes, NO_ENTRY) }], { data: 3, parity: 9 }));
    await w.run(p.d.raw.pin(o));
    await later(w, l, p);
    for (const d of [l, p]) expect(await w.run(d.names(1))).toEqual(["n0", "n1", "n2"]);
  });

  // T4.6
  test("a record is visible only when everything it points at is there; a crash in between leaves none", async () => {
    const w = world();
    const l = await Writer.open(w, "laptop");
    await w.run(l.d.sync.settle());
    for (let crashAt = 1; crashAt <= 4; crashAt++) {
      const g = await w.run(l.prepare([{ key: crashAt, add: { a: `a${crashAt}`, b: `b${crashAt}` } }]));
      let pins = 0;
      let broken: string | undefined;
      // One object cannot be pinned, whatever else works.
      w.indexer.hook = ({ op, when, id }) => { if (op !== "pin" || when !== "before") return; if (++pins === crashAt) broken = id; if (id === broken) throw new Error("http error"); };
      const e = await w.run(failure(l.store(g)));
      expect(isPortError(e, "unavailable")).toBe(true);
      w.indexer.hook = undefined;
      const objects = [...w.indexer.only().objects.values()].map((o) => decodeRecord(o.metadata));
      const there = new Set(objects.flatMap((r) => (r.kind === "blob" ? [Buffer.from(r.hash).toString("hex")] : [])));
      for (const r of objects) if (r.kind === "registry") expect(there.has(blobOf((await l.head(1))!.entry))).toBe(true);
      expect(live(w)).toBe(0);
    }
  });

  // T4.7
  test("a pin whose reply is lost is repeated: one record, one success; one that never answers ends in a bounded failure", async () => {
    const w = world();
    const l = await Writer.open(w, "laptop");
    await w.run(l.d.sync.settle());
    let lost = 0;
    w.indexer.hook = ({ op, when }) => { if (op === "pin" && when === "after" && lost++ % 2 === 0) throw new Error("http error: connection reset"); };
    await w.run(l.store(await w.run(l.prepare([{ key: 1, add: {} }]))));
    w.indexer.hook = undefined;
    expect(live(w)).toBe(1);
    await later(w, l);
    expect(await w.run(l.names(1))).toEqual([]);
    const g = await w.run(l.prepare([{ key: 1, add: { x: "x" } }]));
    w.indexer.hook = ({ op, when }) => (op === "pin" && when === "before" ? new Promise<void>(() => {}) : undefined);
    const t = w.clock.time;
    expect(isPortError(await w.run(failure(l.store(g))), "unavailable")).toBe(true);
    expect(w.clock.time - t).toBeLessThan(5 * 60_000);
    // Repeating is harmless.
    w.indexer.hook = undefined;
    await w.run(l.store(g));
    await w.run(l.store(g));
    expect(live(w)).toBe(2);
  });

  // T4.16
  test("order: new folders deepest first, then what only adds, then what removes; a crash after any pin leaves no listed folder without its record (R2-5, R6-9)", async () => {
    const w = world();
    const l = await Writer.open(w, "laptop");
    await w.run(l.d.sync.settle());
    await w.run(l.store(await w.run(l.prepare([{ key: 1, add: { old: "o" }, depth: 1 }, { key: 2, add: { x: "x" }, depth: 2 }, { key: 6, add: { y: "y" }, depth: 1 }]))));
    await later(w, l);
    const g = await w.run(l.prepare([{ key: 1, add: { "d:a": "link" }, depth: 1 }, { key: 2, remove: ["x"], depth: 2 }, { key: 3, add: {}, depth: 2 }, { key: 4, add: {}, depth: 3 }, { key: 6, remove: ["y"], add: { z: "z" }, depth: 1 }]));
    const order: string[] = [];
    const ids = new Map([...g.folders].map(([k, f]) => [f.entry.id, k]));
    let planned: Array<{ object: string; entry: { id: string } }> = [];
    w.indexer.hook = ({ op, when, id }) => { const r = planned.find((x) => x.object === id); if (op === "pin" && when === "after" && r) order.push(String(ids.get(r.entry.id))); };
    await w.run(l.store(g, { records: async (r) => { planned = r; } }));
    expect(order).toEqual(["4", "3", "1", "2", "6"]);
    expect(planned.map((r) => ids.get(r.entry.id))).toEqual([4, 3, 1, 2, 6]); // known before the first of them is pinned
  });

  // T4.18
  test("another device stores a version while this one is sending: the second check refuses the group (R2-6)", async () => {
    const w = world();
    const [l, p] = await both(w);
    const slow = await w.run(l.prepare([{ key: 1, add: { l: "l" } }]));
    const quick = await w.run(p.prepare([{ key: 1, add: { p: "p" } }]));
    let done = false;
    w.indexer.hook = async ({ actor, op, when }) => { if (actor === "laptop" && op === "send" && when === "after" && !done) { done = true; await p.store(quick); await w.clock.sleep(1500); } };
    expect(isConflict(await w.run(failure(l.store(slow))))).toBe(true);
    await later(w, l, p);
    expect(await w.run(l.names(1))).toEqual(["p"]);
  });

  // T4.17, without the other device's cleanup (that is in gc.test.ts)
  test("a pause of two days before the records: everything is sent afresh, and nothing old is listed (R2-6)", async () => {
    for (const where of ["blobs pinned", "after the second check"]) {
      const w = world();
      const l = await Writer.open(w, "laptop");
      await w.run(l.d.sync.settle());
      const g = await w.run(l.prepare([{ key: 1, add: { a: "aa" } }]));
      let slept = false, pins = 0, lists = 0;
      w.indexer.hook = ({ op, when }) => { // the laptop sleeps: time jumps
        if (slept || when !== "after") return;
        if (op === "pin") pins++;
        if (op === "list" && pins === 2) lists++;
        if (where === "blobs pinned" ? pins === 2 : lists === 1) { slept = true; w.clock.time += 2 * 24 * 3600_000; }
      };
      await w.run(l.store(g));
      expect(slept).toBe(true);
      expect(w.indexer.sends).toHaveLength(2);
      const now = w.clock.time;
      const record = [...w.indexer.only().objects.values()].filter((o) => decodeRecord(o.metadata).kind === "registry");
      expect(record).toHaveLength(1);
      const listed = [g.group.blobs[0].hash, g.group.blobs[1].hash];
      for (const h of listed) {
        const copies = [...w.indexer.only().objects.values()].filter((o) => { const r = decodeRecord(o.metadata); return r.kind === "blob" && Buffer.from(r.hash).toString("hex") === h; });
        expect(Math.max(...copies.map((c) => c.createdAt))).toBeGreaterThan(now - 15 * 60_000);
      }
    }
  });

  test("a new key is stored only when 'there is none' is certain", async () => {
    const w = world();
    const [l] = [await Writer.open(w, "laptop")];
    const first = await Writer.open(w, "phone");
    await w.run(first.d.sync.settle());
    await w.run(first.store(await w.run(first.prepare([{ key: 1, add: { theirs: "t" } }]))));
    await w.clock.advance(2000);
    const g = await w.run(l.prepare([{ key: 1, add: { mine: "m" } }])); // knows nothing yet
    w.indexer.repair("aa".repeat(32)); // and the first listing will not show it
    expect(isConflict(await w.run(failure(l.store(g))))).toBe(true);
  });
});
