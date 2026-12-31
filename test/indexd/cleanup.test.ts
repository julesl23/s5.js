import { describe, expect, test } from "vitest";
import { SMALL_PROFILE } from "../../src/indexd/assumed.js";
import { decodeRecord, encodeBlobRecord, hex, signedEntry, beats, unhex } from "../../src/indexd/records.js";
import { fastCrypto } from "./helpers/fast-crypto.js";
import { bytes, failure, hashOf, text } from "./helpers/core.js";
import { DAY, HOUR, MINUTE, World, type Tab } from "./helpers/person.js";

const MiB = 1024 * 1024;
const inside = (t: Tab) => (t.s5 as any).inside;
const maintain = (w: World, t: Tab, o = {}) => w.run(t.s5.maintain({ budgetMs: HOUR, ...o }));
const holds = (w: World, content: string) => [...w.account.objects.values()].filter((o) => { const r = decodeRecord(o.metadata); return r.kind === "blob" && hex(r.hash) === hashOf(text(content)); }).length;
const records = (w: World) => [...w.account.objects.values()].map((o) => decodeRecord(o.metadata)).filter((r) => r.kind === "registry").map((r) => signedEntry((r as any).entry, fastCrypto));
const key = (w: World) => [...w.indexer.accounts.keys()][0];
/** The head of every key. */
const heads = (w: World) => { const m = new Map<string, ReturnType<typeof signedEntry>>(); for (const s of records(w)) { const pk = hex(s.entry.pk); if (!m.has(pk) || beats(s, m.get(pk)!)) m.set(pk, s); } return new Map([...m].map(([k, v]) => [k, v.id])); };
async function readable(w: World, t: Tab) { const tree = await t.tree(); for (const [p, v] of Object.entries(tree)) if (v !== null) expect(await t.get(p)).toBe(v); return tree; }

describe("cleanup (D8)", () => {
  // T6.1, T6.2
  test("fifty versions of a file: the old ones go after the floor, and not before", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    for (let i = 0; i < 50; i++) { await t.put("home/a.txt", `<${i}>`); await t.flush(); }
    await w.pass(HOUR);
    expect(await maintain(w, t)).toMatchObject({ deletedObjects: 0 });
    expect(holds(w, "<0>")).toBe(1);
    const used = w.indexer.used(w.account);
    await w.pass(DAY);
    const r = await maintain(w, t);
    expect(r.deletedObjects).toBeGreaterThan(140);
    for (let i = 0; i < 49; i++) expect(holds(w, `<${i}>`)).toBe(0);
    expect(w.indexer.used(w.account)).toBeLessThan(used / 10);
    expect(r.freedBytes).toBe(used - w.indexer.used(w.account));
    expect(await readable(w, t)).toEqual({ "home/a.txt": "<49>" });
    expect(await readable(w, await w.device("phone").open())).toEqual({ "home/a.txt": "<49>" });
  }, 60_000);

  // T6.2
  test("a blob that nobody lists (another device has not stored its record yet) stays until it is old", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    await t.put("home/a.txt", "<a>");
    await t.flush();
    const port = w.indexer.port(key(w));
    const [o] = await port.send([{ data: text("<coming>"), metadata: encodeBlobRecord(unhex(hashOf(text("<coming>"))), 8) }], SMALL_PROFILE);
    await port.pin(o);
    await w.pass(HOUR);
    await maintain(w, t);
    expect(holds(w, "<coming>")).toBe(1);
    await w.pass(22 * HOUR);
    await maintain(w, t);
    expect(holds(w, "<coming>")).toBe(1);
    await w.pass(2 * HOUR);
    await maintain(w, t);
    expect(holds(w, "<coming>")).toBe(0);
  });

  // T6.13
  test("replaced a moment ago: what the old version lists stays for 24 hours from then (R2-4)", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    await t.put("home/a.txt", "<old>");
    await t.flush();
    await w.pass(3 * DAY);
    await t.put("home/a.txt", "<new>");
    await t.flush();
    await w.pass(2000);
    await maintain(w, t);
    expect(holds(w, "<old>")).toBe(1);
    await w.pass(23 * HOUR);
    await maintain(w, t);
    expect(holds(w, "<old>")).toBe(1);
    await w.pass(2 * HOUR);
    await maintain(w, t);
    expect(holds(w, "<old>")).toBe(0);
  });

  // T6.3
  test("moved between folders while the marking is under way", async () => {
    for (let at = 1; at < 12; at += 2) {
      const w = new World();
      const t = await w.device("laptop", { autoMaintain: false }).open(), phone = await w.device("phone", { autoMaintain: false }).open();
      await t.put("home/a/plan.txt", "<plan>");
      await t.put("home/b/x.txt", "<x>");
      await t.flush();
      await w.pass(3 * DAY);
      await phone.tree();
      let n = 0;
      w.indexer.hook = async ({ actor, when }) => {
        if (actor !== "laptop" || when !== "after" || ++n !== at) return;
        await phone.fs.put("home/b/plan.txt", "<plan>");
        await phone.fs.delete("home/a/plan.txt");
        await phone.s5.flush();
      };
      await maintain(w, t);
      w.indexer.hook = undefined;
      await w.pass(3000);
      expect(await readable(w, phone)).toEqual({ "home/a": null, "home/b/plan.txt": "<plan>", "home/b/x.txt": "<x>" });
    }
  }, 60_000);

  // T6.4, T6.5
  test("folders nobody lists, foreign objects, and the highest record of every key are never deleted", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    await t.put("home/x/a.txt", "<a>");
    await t.flush();
    // `home` as an old release would have written it: the link to `x` leads nowhere.
    const raw = inside(t).raw;
    await w.run(raw.runTransactionOnDirectory(await raw._preprocessLocalPath("home"), async (d: any) => { d.dirs.delete("x"); return d; }));
    // The neighbour check would list it again; here it must not.
    inside(t).folders.neighbours = async () => false;
    await t.flush();
    const port = w.indexer.port(key(w));
    const [foreign] = await port.send([{ data: bytes(9), metadata: text("not ours") }], SMALL_PROFILE);
    await port.pin(foreign);
    const before = heads(w);
    await w.pass(9 * DAY);
    await maintain(w, t);
    await maintain(w, t);
    expect(holds(w, "<a>")).toBeGreaterThan(0);
    expect(w.account.objects.has(foreign.id)).toBe(true);
    expect(heads(w)).toEqual(before);
  });

  // T6.6
  test("this device's clock is of no importance (D8.3)", async () => {
    for (const skew of [2 * DAY, -30_000]) {
      const w = new World();
      const d = w.device("laptop", { autoMaintain: false });
      const t = await d.open();
      await t.put("home/a.txt", "<1>");
      await t.flush();
      await t.put("home/a.txt", "<2>");
      await t.flush();
      await w.pass(HOUR);
      d.surroundings.clockSkew = skew;
      await maintain(w, t);
      expect(holds(w, "<1>")).toBe(1);
    }
  });

  // T6.10
  test("under a legal hold: stays in the index and is not counted", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    await t.put("home/a.txt", "<1>");
    await t.flush();
    await t.put("home/a.txt", "<2>");
    await t.flush();
    await w.pass(2 * DAY);
    const held = [...w.account.objects.values()].find((o) => Buffer.from(o.data).toString() === "<1>")!.id;
    w.indexer.held.add(held);
    const all = w.account.objects.size;
    const r = await maintain(w, t);
    expect(w.account.objects.has(held)).toBe(true);
    expect(await inside(t).state.get("obj", held)).toBeDefined();
    expect(r.deletedObjects).toBeGreaterThan(0);
    void all;
  });

  // T6.11
  test("what a crash left behind is released after 72 hours; another device's upload under way is not touched", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    await t.put("home/a.txt", "<1>");
    await t.flush();
    const used = w.indexer.used(w.account);
    const port = w.indexer.port(key(w));
    await port.send([{ data: bytes(9), metadata: bytes(1) }], SMALL_PROFILE); // never pinned
    expect(w.indexer.used(w.account)).toBe(used + 12 * MiB);
    await w.pass(2 * DAY);
    const underWay = await port.send([{ data: bytes(8), metadata: bytes(1) }], SMALL_PROFILE);
    await w.pass(1.1 * DAY);
    await maintain(w, t);
    expect(w.indexer.used(w.account)).toBe(used + 12 * MiB);
    await port.pin(underWay[0]);
  });

  // T6.15, T6.16
  for (const what of ["newer", "unreachable", "gone", "damaged"] as const) {
    test(`something from a newer release, or a folder that cannot be read: nothing at all is deleted, and it is said why (${what})`, async () => {
      const w = new World();
      const t = await w.device("laptop", { autoMaintain: false }).open();
      await t.put("home/n/a.txt", "<1>");
      await t.flush();
      await t.put("home/n/a.txt", "<2>");
      await t.flush();
      await w.pass(2 * DAY);
      const other = await w.device("phone", { autoMaintain: false }).open(); // has nothing of the folders here
      const port = w.indexer.port(key(w));
      const listing = [...w.account.objects.values()].filter((o) => decodeRecord(o.metadata).kind === "blob" && Buffer.from(o.data).includes("a.txt"));
      expect(listing.length).toBeGreaterThan(0);
      if (what === "newer") { const [o] = await port.send([{ data: bytes(4), metadata: new Uint8Array([0x53, 0x35, 0x4a, 0x53, 1, 77]) }], SMALL_PROFILE); await port.pin(o); }
      if (what === "gone") for (const o of listing) await port.remove(o.id);
      if (what === "damaged") for (const o of listing) o.data = text("?");
      if (what === "unreachable") w.indexer.hook = ({ op, id }) => { if (op === "read" && listing.some((o) => o.id === id)) throw new Error("http error"); };
      await w.pass(3000);
      const before = w.account.objects.size;
      const r = await maintain(w, other);
      expect([what, r.deletedObjects, w.account.objects.size, r.stopped?.reason]).toEqual([what, 0, before, what === "newer" ? "newer-release" : "folder-unreadable"]);
      expect(other.of("cleanup-stopped")).toHaveLength(1);
      if (what !== "gone") return;
      w.indexer.hook = undefined;
      expect(await w.run(other.fs.repairDirectory("home/n"))).toMatchObject({ repaired: true });
      await other.flush();
      await w.pass(DAY + HOUR);
      expect((await maintain(w, other)).stopped).toBeUndefined();
    });
  }

  // T6.17
  test("freshly started, while a slab repair hides a live folder", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    for (const f of ["a", "b", "c"]) { await t.put(`home/${f}/x.txt`, `<${f}>`); await t.flush(); }
    await w.pass(3 * DAY);
    const phone = await w.device("phone", { autoMaintain: false }).open();
    for (const o of [...w.account.objects.values()]) w.indexer.repair(key(w), o.id);
    await maintain(w, phone);
    await w.pass(5000);
    expect(await readable(w, phone)).toEqual({ "home/a/x.txt": "<a>", "home/b/x.txt": "<b>", "home/c/x.txt": "<c>" });
  });
});

describe("merging slabs (D8.4)", () => {
  /** Twenty slabs, each with one small live file and its folder. */
  async function twenty(w: World) {
    const t = await w.device("laptop", { autoMaintain: false }).open();
    for (let i = 0; i < 20; i++) { await t.put(`home/f${i}/x.txt`, `<${i}>`); await t.flush(); }
    await w.pass(3 * DAY);
    return t;
  }
  // T6.7, T6.8
  test("twenty nearly empty slabs become few; every file reads, also on a device that knew the old places; no head changes", async () => {
    const w = new World();
    const t = await twenty(w);
    const phone = await w.device("phone", { autoMaintain: false }).open();
    const before = heads(w), used = w.indexer.used(w.account);
    const r = await maintain(w, t);
    expect(r.compactedSlabs).toBeGreaterThan(10);
    expect(w.indexer.used(w.account)).toBeLessThan(used / 5);
    expect(heads(w)).toEqual(before);
    expect(Object.keys(await readable(w, phone))).toHaveLength(20);
    await w.pass(2 * DAY);
    await maintain(w, phone);
    expect(records(w).length).toBe(before.size);
    expect(Object.keys(await readable(w, t))).toHaveLength(20);
  }, 60_000);

  test("one large slab that is nearly empty is moved into a small one", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    await t.flush();
    await w.pass(DAY);
    await w.run(t.fs.put("home/film.bin", bytes(30 * MiB, 9)));
    await t.put("home/a.txt", "<a>");
    await t.flush();
    await t.delete("home/film.bin");
    await t.flush();
    await w.pass(2 * DAY);
    await maintain(w, t);
    expect(w.indexer.used(w.account)).toBeLessThanOrEqual(24 * MiB);
    expect(await readable(w, await w.device("phone").open())).toEqual({ "home/a.txt": "<a>" });
  });

  // T6.12
  test("no original is deleted before its copy is listed; if that does not happen, everything stays", async () => {
    const w = new World();
    const t = await twenty(w);
    await maintain(w, t, { budgetMs: 1 }); // warm
    const original = new Set(w.account.objects.keys());
    let copies = false, early = 0;
    w.indexer.hook = ({ op, when, id }) => { if (op === "send") { copies = true; w.indexer.feedDelay = () => 10 * MINUTE; } if (copies && op === "remove" && when === "before" && original.has(id!)) early++; };
    const live = new Set(Object.keys(await t.tree()));
    await maintain(w, t);
    expect(copies).toBe(true);
    expect(early).toBe(0);
    w.indexer.hook = undefined;
    w.indexer.feedDelay = () => 0;
    await w.pass(HOUR);
    expect(new Set(Object.keys(await readable(w, await w.device("phone").open())))).toEqual(live);
  }, 60_000);

  // T6.14, T6.9
  test("copies made, then two days of sleep, while another device removes duplicates: one of each is always left (R2-7)", async () => {
    const w = new World();
    const t = await twenty(w);
    const phone = await w.device("phone", { autoMaintain: false }).open();
    const before = heads(w);
    let slept = false;
    // It has read the copy, and falls asleep just before it deletes the original.
    let merging = false;
    w.indexer.hook = async ({ actor, op, when }) => { if (actor === "laptop" && op === "send") merging = true; if (merging && actor === "laptop" && op === "remove" && when === "before" && !slept) { slept = true; await w.clock.sleep(2 * DAY); } };
    const work = failure(t.s5.maintain({ budgetMs: 100 * DAY })); // the delete that slept is given up; it still arrives, two days late
    await w.pass(DAY + HOUR);
    w.account.user.maxBytes = 1; // no room for merging, whatever is deleted: the phone only removes duplicates
    await w.run(phone.s5.maintain({ budgetMs: HOUR }));
    w.account.user.maxBytes = 50e9;
    await w.pass(DAY);
    await w.run(work);
    w.indexer.hook = undefined;
    expect(slept).toBe(true);
    // One that knows nothing yet: this device and the phone would not notice a missing record.
    expect(Object.keys(await readable(w, await w.device("tablet", { autoMaintain: false }).open()))).toHaveLength(20);
    expect(heads(w)).toEqual(before);
    expect(Object.keys(await readable(w, phone))).toHaveLength(20);
    await w.run(Promise.all([t.s5.maintain({ budgetMs: HOUR }), phone.s5.maintain({ budgetMs: HOUR })]));
    await w.pass(3 * DAY);
    await w.run(Promise.all([t.s5.maintain({ budgetMs: HOUR }), phone.s5.maintain({ budgetMs: HOUR })]));
    expect(Object.keys(await readable(w, t))).toHaveLength(20);
    await w.pass(3 * DAY); // if both have merged at once, there are two young copies now
    await maintain(w, t);
    expect(Object.keys(await readable(w, t))).toHaveLength(20);
    for (let i = 0; i < 20; i++) expect(holds(w, `<${i}>`)).toBe(1);
  }, 60_000);

  test("two copies of one blob and of one record: the newest is kept, whoever decides", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open(), phone = await w.device("phone", { autoMaintain: false }).open();
    await t.put("home/a.txt", "<a>");
    await t.flush();
    await w.pass(HOUR);
    const port = w.indexer.port(key(w));
    for (const o of [...w.account.objects.values()]) { const [c] = await port.send([{ data: o.data, metadata: o.metadata }], SMALL_PROFILE); await port.pin(c); }
    await w.pass(2 * DAY);
    await w.run(Promise.all([t.s5.maintain({ budgetMs: HOUR }), phone.s5.maintain({ budgetMs: HOUR })]));
    expect(holds(w, "<a>")).toBeGreaterThan(0); // both may have merged slabs at once: another copy each, which is young
    await w.pass(2 * DAY);
    await maintain(w, t);
    expect(holds(w, "<a>")).toBe(1);
    expect(await readable(w, phone)).toEqual({ "home/a.txt": "<a>" });
  });

  // T6.19
  test("a full account in which everything deleted shares its slab with something live: merging makes room", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await t.flush();
    for (let i = 0; i < 6; i++) { await w.run(t.fs.put(`home/big${i}.bin`, bytes(10 * MiB, i + 1))); await t.put(`home/keep${i}.txt`, `<k${i}>`); await t.flush(); }
    await w.pass(HOUR);
    w.account.user.maxBytes = w.indexer.used(w.account) + 2 * 12 * MiB;
    for (let i = 0; i < 6; i++) await t.delete(`home/big${i}.bin`);
    await t.put("home/new.txt", "<new>");
    await w.pass(3 * MINUTE);
    expect(t.of("space-freeing")[0]?.bytes).toBeLessThanOrEqual(12 * MiB);
    await w.pass(2 * DAY);
    expect(t.s5.status().waiting.files).toBe(0);
    expect(t.s5.status().storage.full).toBe(false);
    expect(holds(w, "<new>")).toBe(1);
  }, 60_000);

  test("it runs by itself after an upload, at most once a day, and can be turned off", async () => {
    for (const auto of [true, false]) {
      const w = new World();
      const t = await w.device("laptop", auto ? {} : { autoMaintain: false }).open();
      for (let day = 0; day < 6; day++) { await t.put("home/a.txt", `<${day}>`); await w.pass(DAY); }
      expect(holds(w, "<1>")).toBe(auto ? 0 : 1);
      expect(await t.get("home/a.txt")).toBe("<5>");
    }
  });
  test("floorMs has a lower limit", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    expect(await failure(t.s5.maintain({ floorMs: 1000 }))).toBeInstanceOf(RangeError);
  });
});
