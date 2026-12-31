import { describe, expect, test } from "vitest";
import { GROUP_MAX_BYTES, SMALL_PROFILE, slabBytes } from "../../src/indexd/assumed.js";
import { isS5IndexdClosedError, isS5IndexdStorageFullError, isS5IndexdUpdateRequiredError, isS5IndexdWaitingChangesError, isS5IndexerUnavailableError } from "../../src/indexd/errors.js";
import { isS5DirectoryLoadError } from "../../src/fs/errors.js";
import { blobOf, decodeRecord, hex, signedEntry, beats } from "../../src/indexd/records.js";
import { DirV1Serialiser } from "../../src/fs/dirv1/serialisation.js";
import { fastCrypto } from "./helpers/fast-crypto.js";
import { bytes, failure, hashOf } from "./helpers/core.js";
import { HOUR, MINUTE, World, type Tab } from "./helpers/person.js";

const MiB = 1024 * 1024;
const inside = (t: Tab) => (t.s5 as any).inside;
const big = (n: number, fill: number) => { const b = bytes(n, fill); b[0] = 0x3c; return b; };
/** Files listed by the newest stored versions, and whether each is stored. */
function network(w: World) {
  const blobs = new Map<string, Uint8Array>();
  const heads = new Map<string, ReturnType<typeof signedEntry>>();
  for (const o of w.account.objects.values()) {
    const r = decodeRecord(o.metadata);
    if (r.kind === "blob") blobs.set(hex(r.hash), o.data);
    if (r.kind !== "registry") continue;
    const s = signedEntry(r.entry, fastCrypto), pk = hex(s.entry.pk);
    if (!heads.has(pk) || beats(s, heads.get(pk)!)) heads.set(pk, s);
  }
  const files: Array<{ name: string; hash: string; stored: boolean }> = [];
  for (const s of heads.values()) {
    const b = blobs.get(blobOf(s.entry));
    if (!b || b[0] === 0x8d) continue;
    for (const [name, f] of DirV1Serialiser.deserialise(b).files) files.push({ name, hash: hex(f.hash), stored: blobs.has(hex(f.hash)) });
  }
  return files;
}
const quiet = async (w: World, t: Tab) => { await t.flush(); await w.pass(HOUR); t.events.length = 0; w.indexer.sends.length = 0; };

describe("when and what (D5.6, D5.7)", () => {
  test("metered, reloading, a large file saved again and again (T5.5, the rest)", async () => {
    for (const [name, expected, act] of [
      ["metered", 1, async (_: Tab, d: any) => { d.surroundings.isMetered = true; }],
      ["said by the app", 1, async (t: Tab) => t.s5.setMetered(true)],
      ["a 45 MiB file every 4 minutes", 12, undefined],
    ] as const) {
      const w = new World();
      const d = w.device("laptop");
      const t = await d.open();
      await quiet(w, t);
      await act?.(t, d);
      const size = name.startsWith("a 45") ? 45 * MiB : 100;
      if (size > 1000) { await w.run(t.fs.put("home/doc", big(size, 99))); await quiet(w, t); }
      for (let i = 0; i < 15; i++) { await w.run(t.fs.put("home/doc", big(size, i + 1))); await w.pass(4 * MINUTE); }
      expect(w.indexer.sends.length, name).toBeLessThanOrEqual(expected);
      expect(w.indexer.sends.length, name).toBeGreaterThan(0);
    }
    const w = new World();
    const d = w.device("laptop");
    let t = await d.open();
    await quiet(w, t);
    for (let i = 0; i < 30; i++) { await t.put("home/a.txt", `${i}`); await t.close(); t = await d.open(); await w.pass(2 * MINUTE); }
    expect(w.indexer.sends.length).toBeLessThanOrEqual(12 + 6); // a few at once, then one for every 5 minutes
  }, 180_000);

  // T5.40. The owner, 2026-12-31: a user's machine is no place to keep the only copy.
  test("whoever stops is safe within seconds: 15 seconds after the last change, at once on leaving, at once on opening again", async () => {
    const w = new World(), d = w.device("laptop");
    let t = await d.open();
    await quiet(w, t);
    await t.put("home/a.txt", "1");
    await w.pass(10_000);
    await t.put("home/a.txt", "2"); // still at it
    await w.pass(10_000);
    expect(w.indexer.sends).toHaveLength(0);
    await w.pass(12_000);
    expect(w.indexer.sends).toHaveLength(1);
    expect(t.s5.status().waiting.folders).toBe(0);
    await t.put("home/a.txt", "3");
    await w.pass(25_000);
    expect(w.indexer.sends).toHaveLength(2); // not only once every few minutes
    await t.put("home/a.txt", "4");
    d.surroundings.hide();
    await w.pass(6000);
    expect(w.indexer.sends).toHaveLength(3);
    await t.put("home/a.txt", "5");
    t.crash();
    t = await d.open();
    await w.pass(6000);
    expect(w.indexer.sends).toHaveLength(4);
  });
  test("after hours of work without a break, leaving still uploads at once", async () => {
    for (const every of [5000, 20_000, 3 * MINUTE]) {
      const w = new World(), d = w.device("laptop"), t = await d.open();
      await quiet(w, t);
      const began = w.clock.time;
      for (let i = 0, at = 0; at < 2 * HOUR; at += every, i++) { await t.put("home/a.txt", `${i}`); await w.pass(every); }
      const times = [began, ...w.indexer.sends.map((s) => s.at)];
      const longest = Math.max(...times.slice(1).map((x, i) => x - times[i]));
      expect(longest, `${every}`).toBeLessThanOrEqual(5 * MINUTE + 20_000);
      await t.put("home/a.txt", "the last one");
      const before = w.indexer.sends.length;
      d.surroundings.hide();
      await w.pass(6000);
      expect(w.indexer.sends.length, `${every}`).toBe(before + 1);
    }
  }, 180_000);
  test("closing: the browser asks while something is not uploaded, and the upload begins; not afterwards, and not if the app does not want it", async () => {
    const w = new World(), d = w.device("laptop"), t = await d.open();
    await quiet(w, t);
    expect(d.surroundings.closing()).toBe(false);
    await t.put("home/a.txt", "a");
    expect(d.surroundings.closing()).toBe(true);
    await w.pass(6000);
    expect(w.indexer.sends).toHaveLength(1);
    expect(d.surroundings.closing()).toBe(false);
    await t.put("home/a.txt", "b");
    await t.close();
    expect(d.surroundings.closing()).toBe(false); // the app has closed it on purpose, and close() said how much waits
    const silent = await d.open({ warnBeforeClosing: false });
    d.online = false;
    await silent.put("home/a.txt", "c");
    expect(d.surroundings.closing()).toBe(false);
  });

  test("40 MiB of new files go at once", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await quiet(w, t);
    await t.put("home/a.txt", "a");
    await w.pass(2 * MINUTE);
    expect(w.indexer.sends).toHaveLength(1);
    await w.run(t.fs.put("home/v.bin", big(41 * MiB, 7)));
    await w.pass(1000);
    expect(w.indexer.sends).toHaveLength(2);
  });

  // T3.11
  test("small uploads use 3+9, larger ones the default profile", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await t.put("home/a.txt", "a");
    await t.flush();
    expect(w.indexer.sends.at(-1)).toMatchObject({ slabs: 1, sent: 48 * MiB });
    await w.run(t.fs.put("home/b.bin", big(30 * MiB, 3)));
    await t.flush();
    expect(w.indexer.sends.at(-1)).toMatchObject({ slabs: 1, sent: 120 * MiB });
  });

  // T3.9
  test("the same bytes put again are sent again, never taken from an older object", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await t.put("home/a.txt", "same");
    await t.flush();
    await t.delete("home/a.txt");
    await t.flush();
    await t.put("home/b.txt", "same");
    await t.flush();
    const copies = [...w.account.objects.values()].filter((o) => { const r = decodeRecord(o.metadata); return r.kind === "blob" && hex(r.hash) === hashOf(new TextEncoder().encode("same")); });
    expect(copies).toHaveLength(2);
  });

  // T5.21
  test("much more than one group: complete groups one after the other, also over a crash", async () => {
    const w = new World();
    const d = w.device("laptop");
    let t = await d.open();
    await quiet(w, t);
    d.online = false;
    const size = Math.floor((GROUP_MAX_BYTES * 3.4) / 60);
    for (let i = 0; i < 60; i++) await w.run(t.fs.put(`home/f${String(i).padStart(2, "0")}.bin`, big(size, i + 1)));
    d.online = true;
    let sends = 0, bad = 0;
    w.indexer.hook = ({ op, when }) => {
      if (op === "pin" && when === "after") bad += network(w).filter((f) => !f.stored).length;
      if (op === "send" && when === "before" && ++sends === 3) { t.crash(); return new Promise<void>(() => {}); }
    };
    await w.pass(2 * MINUTE);
    expect(sends).toBe(3);
    const stored = network(w).filter((f) => f.name.startsWith("f")).length;
    expect(stored).toBeGreaterThan(25);
    expect(stored).toBeLessThan(60);
    const before = w.indexer.sends.reduce((n, s) => n + s.bytes, 0);
    t = await d.open();
    await t.flush();
    expect(network(w).filter((f) => f.name.startsWith("f") && f.stored)).toHaveLength(60);
    expect(bad).toBe(0);
    expect(w.indexer.sends.reduce((n, s) => n + s.bytes, 0) - before).toBeLessThan(size * (60 - stored + 2));
  }, 60_000);

  test("a file too large for a group is sent ahead, and other changes do not wait for it (R6-22)", async () => {
    const w = new World();
    const t = await w.device("laptop", { upload: { everyMs: 5 * MINUTE } }).open();
    await quiet(w, t);
    w.indexer.uplink = 1250; // bytes per ms: 10 Mbit/s
    await t.put("home/a.txt", "a");
    await t.flush(); // measures the connection
    await w.run(t.fs.put("home/film.bin", big(200 * MiB, 5)));
    await w.pass(MINUTE + 1000);
    await t.put("home/b.txt", "b");
    await w.pass(8 * MINUTE);
    expect(network(w).some((f) => f.name === "film.bin")).toBe(false);
    expect(network(w).some((f) => f.name === "b.txt")).toBe(true);
    await w.pass(20 * MINUTE);
    expect(network(w).find((f) => f.name === "film.bin")).toMatchObject({ stored: true });
    expect(w.indexer.sends.filter((s) => s.bytes > 100 * MiB)).toHaveLength(1);
    expect(t.s5.status().waiting.files).toBe(0);
  }, 60_000);

  test("a connection too slow for one small upload is reported", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await quiet(w, t);
    w.indexer.uplink = 60; // 0.5 Mbit/s
    await t.put("home/a.txt", "a");
    await w.pass(40 * MINUTE);
    expect(t.of("upload-blocked").map((e) => e.reason)).toContain("too-slow");
    expect(t.s5.status().waiting.files).toBe(1);
  });

  // T5.23
  test("flush: waits for what was saved before, not for later saves; two share one upload; refused: the changes stay", async () => {
    const w = new World();
    const d = w.device("laptop");
    const t = await d.open();
    await quiet(w, t);
    await t.put("home/a.txt", "a");
    let later: Promise<void> | undefined;
    w.indexer.hook = ({ op, when }) => { if (op === "send" && when === "before" && !later) later = t.fs.put("home/later.txt", "later"); };
    await w.run(Promise.all([t.s5.flush(), t.s5.flush()]));
    await w.run(later!);
    expect(w.indexer.sends).toHaveLength(1);
    expect(await t.s5.waiting()).toEqual(["home/later.txt"]);
    d.online = false;
    expect(isS5IndexerUnavailableError(await w.run(failure(t.s5.flush())))).toBe(true);
    expect(await t.s5.waiting()).toEqual(["home/later.txt"]);
    const stop = new AbortController();
    d.online = true;
    w.indexer.hook = ({ op }) => (op === "send" ? new Promise<void>(() => {}) : undefined);
    const f = failure(t.s5.flush({ signal: stop.signal }));
    await w.pass(1000);
    stop.abort();
    expect((await w.run(f)).name).toBe("AbortError");
  });

  test("flush rejects while one folder is held back, and the others are stored (R6-21)", async () => {
    const w = new World();
    const L = w.device("laptop");
    const laptop = await L.open(), phone = await w.device("phone").open();
    await laptop.put("home/x/a.txt", "a");
    await quiet(w, laptop);
    await phone.put("home/x/p.txt", "p");
    await phone.flush();
    await w.pass(3000);
    const listing = network(w).find((f) => f.name === "p.txt")!;
    void listing;
    // The phone's version of the folder cannot be read for a while.
    const newest = [...w.account.objects.values()].filter((o) => { const r = decodeRecord(o.metadata); return r.kind === "blob" && Buffer.from(o.data).includes("p.txt"); });
    w.indexer.hook = ({ actor, op, id }) => { if (actor === "laptop" && op === "read" && newest.some((o) => o.id === id)) throw new Error("http error"); };
    L.online = false;
    await laptop.put("home/x/l.txt", "l");
    await laptop.put("home/other.txt", "o");
    L.online = true;
    const e = await w.run(failure(laptop.s5.flush()));
    expect(isS5DirectoryLoadError(e) && e.retryable && e.path).toBe("home/x");
    expect(network(w).some((f) => f.name === "other.txt")).toBe(true);
    expect(laptop.of("upload-blocked").at(-1)).toMatchObject({ reason: "folder-unreadable", path: "home/x" });
    w.indexer.hook = undefined;
    await laptop.flush();
    expect(network(w).map((f) => f.name).sort()).toEqual(["a.txt", "l.txt", "other.txt", "p.txt"]);
  });

  // T5.39
  test("a moved file is always in at least one folder of the account (R6-9)", async () => {
    for (let crashAt = 0; crashAt <= 7; crashAt++) for (const what of ["move", "swap", "log", "twice", "exchange", "edit"] as const) {
      const w = new World();
      const d = w.device("laptop");
      let t = await d.open();
      await t.put("home/a/plan.txt", "<plan>");
      await t.put("home/b/other.txt", "<other>");
      await quiet(w, t);
      d.online = false;
      const must = ["<plan>"];
      if (what === "move") { await t.put("home/b/plan.txt", "<plan>"); await t.delete("home/a/plan.txt"); }
      if (what === "swap") { must.push("<other>"); await t.put("home/b/plan.txt", "<plan>"); await t.delete("home/a/plan.txt"); await t.put("home/a/other.txt", "<other>"); await t.delete("home/b/other.txt"); }
      // Moved on before the first move was uploaded: only its last place is still waiting.
      if (what === "twice") { await t.put("home/c/plan.txt", "<plan>"); await t.delete("home/a/plan.txt"); await t.put("home/b/plan.txt", "<plan>"); await t.delete("home/c/plan.txt"); await t.delete("home/c"); }
      // Changed and moved in one go: one of the two versions is always there.
      if (what === "edit") { must.pop(); await t.put("home/b/plan.txt", "<plan, changed>"); await t.delete("home/a/plan.txt"); await t.put("home/a/other.txt", "<other, changed>"); await t.delete("home/b/other.txt"); }
      // Each saved under the other's name: they wait for each other, and must not do so for ever.
      if (what === "exchange") { must.pop(); await t.put("home/a/plan.txt", "<other>"); await t.put("home/b/other.txt", "<plan>"); }
      if (what === "log") { await t.put("home/b/archive.txt", "<plan>"); await t.put("home/a/plan.txt", "<new log>"); }
      const expected = await t.tree();
      let pins = 0;
      const check = () => { const now = new Set(network(w).filter((f) => f.stored).map((f) => f.hash)); for (const m of must) expect([crashAt, what, m, now.has(hashOf(new TextEncoder().encode(m)))]).toEqual([crashAt, what, m, true]); };
      const wrong: unknown[] = [];
      w.indexer.hook = ({ op, when }) => {
        if (op !== "pin" || when !== "after") return;
        try { check(); if (what === "edit") for (const n of ["plan.txt", "other.txt"]) expect([crashAt, n, network(w).some((f) => f.stored && f.name === n)]).toEqual([crashAt, n, true]); } catch (e) { wrong.push(e); }
        if (++pins === crashAt) { t.crash(); return new Promise<void>(() => {}); }
      };
      d.online = true;
      await w.pass(3 * MINUTE);
      if (crashAt) { if (pins < crashAt) t.crash(); pins = 1000; t = await d.open(); }
      await t.flush();
      if (wrong.length) throw wrong[0];
      expect(await t.tree()).toEqual(expected);
      await w.pass(3000);
      expect(await (await w.device("phone").open()).tree()).toEqual(expected);
    }
  }, 90_000);
});

describe("tabs, closing, signing out, updates", () => {
  // T5.17
  test("another tab uploads what a closed one has saved; never two at once; the last one leaves it for the next opening", async () => {
    const w = new World();
    const d = w.device("laptop");
    const a = await d.open(), b = await d.open();
    await quiet(w, a);
    let now = 0, most = 0;
    w.indexer.hook = async ({ op, when }) => { if (op !== "send") return; if (when === "before") { most = Math.max(most, ++now); await w.clock.sleep(3000); } else now--; };
    await a.put("home/a.txt", "a");
    expect(await a.close()).toBe(1);
    await b.put("home/b.txt", "b");
    await w.pass(3 * MINUTE);
    expect(network(w).map((f) => f.name).sort()).toEqual(["a.txt", "b.txt"]);
    const c = await d.open();
    await b.put("home/c.txt", "c");
    await w.run(Promise.all([b.s5.flush(), c.s5.flush()]));
    expect(most).toBe(1);
    expect(b.of("uploaded").length).toBeGreaterThan(0);
    expect(c.of("uploaded").length).toBeGreaterThan(0); // every tab is told
    await c.close();
    await b.put("home/d.txt", "d");
    w.indexer.hook = ({ op, when }) => { if (op === "send" && when === "after") { b.crash(); return new Promise<void>(() => {}); } };
    void b.s5.flush().catch(() => {});
    await w.pass(MINUTE);
    w.indexer.hook = undefined;
    expect(network(w).some((f) => f.name === "d.txt")).toBe(false);
    await d.open();
    await w.pass(20 * MINUTE);
    expect(network(w).some((f) => f.name === "d.txt")).toBe(true);
  });

  // T5.24
  test("signing out", async () => {
    const w = new World();
    const d = w.device("laptop");
    const t = await d.open(), other = await d.open();
    await t.put("home/a.txt", "a");
    const e = await w.run(failure(t.s5.signOut()));
    expect(isS5IndexdWaitingChangesError(e) && e.changes).toBeGreaterThan(0);
    expect(await t.get("home/a.txt")).toBe("a");
    await t.flush();
    await t.put("home/b.txt", "b");
    await w.run(t.s5.signOut({ discardWaiting: true }));
    await w.pass(10);
    expect(isS5IndexdClosedError(await w.run(failure(other.fs.put("home/c.txt", "c"))))).toBe(true);
    expect(isS5IndexdClosedError(await w.run(failure(t.fs.get("home/a.txt"))))).toBe(true);
    const again = await d.connect();
    expect(again.status).toBe("approval-required");
    const back = await d.open();
    expect(await back.tree()).toEqual({ "home/a.txt": "a" });
  });

  // T5.25
  test("a record of a newer release: saves go on, nothing is uploaded, and it is said why", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await quiet(w, t);
    const port = w.indexer.port([...w.indexer.accounts.keys()][0]);
    const [o] = await port.send([{ data: bytes(5), metadata: new Uint8Array([0x53, 0x35, 0x4a, 0x53, 9, 1, 1, 2, 3]) }], SMALL_PROFILE);
    await port.pin(o);
    await w.pass(3000);
    w.indexer.sends.length = 0;
    await t.put("home/a.txt", "a");
    await w.pass(HOUR);
    expect(w.indexer.sends).toHaveLength(0);
    expect(t.of("upload-blocked").map((e) => e.reason)).toEqual(["update-required"]);
    const e = await w.run(failure(t.s5.flush()));
    expect(isS5IndexdUpdateRequiredError(e) && e.reason).toBe("newer-release");
    expect(await t.get("home/a.txt")).toBe("a");
  });

  // T5.37
  test("an old tab beside a new one stops, and says so", async () => {
    const w = new World();
    const d = w.device("laptop");
    const old = await d.open();
    await quiet(w, old);
    await old.put("home/a.txt", "a");
    const { store } = inside(old).state;
    const there = await store.get("format");
    const now = JSON.parse(new TextDecoder().decode(there.value));
    await store.commit([], [["format", new TextEncoder().encode(JSON.stringify({ ...now, oldest: 2 }))]]);
    const e = await w.run(failure(old.fs.put("home/b.txt", "b")));
    expect(isS5IndexdUpdateRequiredError(e)).toBe(true);
    expect(e).toMatchObject({ reason: "newer-tab", saved: false });
    expect(old.of("upload-blocked").at(-1)).toMatchObject({ reason: "update-required" });
    await w.pass(HOUR);
    expect(w.indexer.sends).toHaveLength(0);
    expect((await w.run(failure(d.connect()))).reason).toBe("newer-store");
  });
});

// T5.7, T5.38
describe("a full account (R6-8)", () => {
  const slab = slabBytes(SMALL_PROFILE);
  async function full(w: World, freeSlabs: number) {
    const d = w.device("laptop");
    const t = await d.open();
    await t.flush();
    await w.run(t.fs.put("home/old/film.bin", big(30 * MiB, 9)));
    await t.flush(); // the film has a slab of its own
    await t.put("home/old/a.txt", "a");
    await t.put("home/keep/m.txt", "<moved>");
    await quiet(w, t);
    const user = w.account.user;
    user.maxBytes = w.indexer.used(w.account) + freeSlabs * slab;
    return { d, t, user };
  }
  test("saves go on, two slabs stay in reserve, and everything goes up when there is room", async () => {
    const w = new World();
    const { t, user } = await full(w, 2);
    await t.put("home/new.txt", "new");
    await w.pass(2 * MINUTE);
    expect(w.indexer.sends).toHaveLength(0);
    expect(t.of("upload-blocked").map((e) => e.reason)).toEqual(["storage-full"]);
    const e = await w.run(failure(t.s5.flush()));
    expect(isS5IndexdStorageFullError(e) && e.reserveBytes).toBe(2 * slab);
    expect(t.s5.status().storage).toMatchObject({ full: true, reserveBytes: 2 * slab });
    user.maxBytes += slab;
    await w.pass(61 * MINUTE);
    expect(t.s5.status().waiting.files).toBe(0);
    expect(t.of("upload-resumed")).toHaveLength(1);
  });

  // T6.18
  // Found by T5.27 (seeds 118280, 141920 and 142560, phrase 5).
  test("a file that was moved twice stays where it is stored until its last place is stored", async () => {
    const w = new World();
    const { t } = await full(w, 2);
    await t.put("home/new/m.txt", "<moved>");
    await t.delete("home/keep/m.txt");
    await t.put("home/last/m.txt", "<moved>");
    await t.delete("home/new/m.txt");
    await w.pass(3 * HOUR);
    expect(network(w).map((f) => f.name)).toContain("m.txt");
    expect(t.s5.status().waiting.files).toBeGreaterThan(0);
    await t.delete("home/old/film.bin"); // another delete still goes
    await w.pass(2 * HOUR);
    expect(network(w).map((f) => f.name)).not.toContain("film.bin");
    expect(network(w).map((f) => f.name)).toContain("m.txt");
    await w.pass(48 * HOUR);
    expect(t.s5.status().waiting.files).toBe(0);
    expect(await (await w.device("phone").open()).tree()).toMatchObject({ "home/last/m.txt": "<moved>" });
  });

  test("deletes go up and use the reserve; the app is told when the space is there; then everything goes up by itself", async () => {
    const w = new World();
    const { t } = await full(w, 2);
    await t.put("home/old/new.txt", "new");
    await t.delete("home/old/film.bin");
    await t.put("home/new/m.txt", "<moved>");
    await t.delete("home/keep/m.txt");
    await w.pass(2 * MINUTE);
    expect(w.indexer.sends).toHaveLength(1);
    const names = () => network(w).map((f) => f.name).sort();
    expect(names()).toEqual(["a.txt", "m.txt"]); // the film is gone, the moved file is not
    expect(await t.s5.waiting()).toEqual(expect.arrayContaining(["home/keep/m.txt", "home/new/m.txt", "home/old/new.txt"]));
    const [line] = t.of("space-freeing");
    expect(line.bytes).toBe(40 * MiB);
    expect(line.from - w.clock.time).toBeGreaterThan(23.9 * HOUR);
    expect(line.from - w.clock.time).toBeLessThan(24.1 * HOUR);
    expect(t.s5.status().storage.freeing).toEqual([{ bytes: line.bytes, from: line.from }]);
    await w.pass(23 * HOUR);
    expect(t.s5.status().waiting.files).toBeGreaterThan(0);
    await w.pass(line.from - w.clock.time + 2 * MINUTE); // not only at the next hourly attempt
    expect(t.s5.status().waiting.files).toBe(0);
    expect(names()).toEqual(["a.txt", "m.txt", "new.txt"]);
    expect(t.s5.status().storage.freeing).toEqual([]);
  });

  test("the last slab is kept if deleting has given nothing back; another app has used up the reserve", async () => {
    const w = new World();
    const { t, user } = await full(w, 2);
    await t.put("home/new.txt", "new");
    await t.delete("home/old/a.txt"); // shares its slab with the listing of a live folder
    await w.pass(2 * MINUTE);
    expect(w.indexer.sends).toHaveLength(1);
    await t.delete("home/keep/m.txt");
    await w.pass(3 * HOUR);
    expect(w.indexer.sends).toHaveLength(1);
    user.maxBytes = w.indexer.used(w.account);
    const e = await w.run(failure(t.s5.flush()));
    expect(isS5IndexdStorageFullError(e) && e.reserveBytes).toBe(0);
  });
});
