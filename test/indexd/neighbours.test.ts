import { describe, expect, test } from "vitest";
import { DirV1Serialiser } from "../../src/fs/dirv1/serialisation.js";
import { beats, blobOf, decodeRecord, hex, signedEntry } from "../../src/indexd/records.js";
import { fastCrypto } from "./helpers/fast-crypto.js";
import { failure } from "./helpers/core.js";
import { HOUR, MINUTE, World, type Tab } from "./helpers/person.js";

/** Folders that the newest stored version of the folder with `file` lists. */
function storedDirs(w: World, file: string): string[] {
  const blobs = new Map<string, Uint8Array>();
  const heads = new Map<string, ReturnType<typeof signedEntry>>();
  for (const o of w.account.objects.values()) {
    const r = decodeRecord(o.metadata);
    if (r.kind === "blob") blobs.set(hex(r.hash), o.data);
    if (r.kind !== "registry") continue;
    const s = signedEntry(r.entry, fastCrypto), pk = hex(s.entry.pk);
    if (!heads.has(pk) || beats(s, heads.get(pk)!)) heads.set(pk, s);
  }
  for (const s of heads.values()) {
    const b = blobs.get(blobOf(s.entry));
    if (!b || b[0] === 0x8d) continue;
    const dir = DirV1Serialiser.deserialise(b);
    if (dir.files.has(file)) return [...dir.dirs.keys()].sort();
  }
  return [];
}

async function trips(w: World) {
  const L = w.device("laptop"), P = w.device("phone");
  const laptop = await L.open();
  await w.run(laptop.fs.createDirectory("home", "trips"));
  await laptop.put("home/a.txt", "a");
  await laptop.flush();
  await w.pass(12 * MINUTE);
  const phone = await P.open();
  await phone.tree();
  await laptop.tree();
  await w.pass(HOUR);
  laptop.events.length = phone.events.length = 0;
  return { L, P, laptop, phone };
}
const settle = async (w: World, ...tabs: Tab[]) => { for (let i = 0; i < 2; i++) { for (const t of tabs) await t.flush(); await w.pass(12 * MINUTE); } };

describe("a folder and its parent are different keys (D5.5, two checks)", () => {
  // T5.12 a
  test("removed here, filled there: it stays listed, and the file can be read", async () => {
    for (const moment of ["before", "during"] as const) {
      const w = new World();
      const { L, laptop, phone } = await trips(w);
      L.online = false;
      expect(await laptop.delete("home/trips")).toBe(true);
      await phone.put("home/trips/p.txt", "p");
      if (moment === "before") await phone.flush();
      else {
        let done = false;
        w.indexer.hook = async ({ actor, op, when }) => { if (actor === "laptop" && op === "send" && when === "after" && !done) { done = true; await phone.s5.flush(); await w.clock.sleep(1500); } };
      }
      await w.pass(3000);
      L.online = true;
      // The first upload is right already: the phone's file is never hidden, not even until the next look.
      await laptop.flush();
      expect([moment, storedDirs(w, "a.txt")]).toEqual([moment, ["trips"]]);
      expect(laptop.of("upload-blocked").filter((e) => e.reason !== "offline")).toEqual([]);
      await w.pass(10);
      expect(laptop.of("conflict")).toHaveLength(1);
      await settle(w, laptop, phone);
      for (const t of [laptop, phone]) expect(await t.tree()).toEqual({ "home/a.txt": "a", "home/trips/p.txt": "p" });
      expect(laptop.of("conflict").map((c) => c.path)).toEqual(["home/trips"]);
    }
  });
  // T5.12 b
  test("filled here, removed there: listed again", async () => {
    for (const moment of ["before", "during"] as const) {
      const w = new World();
      const { L, laptop, phone } = await trips(w);
      L.online = false;
      await laptop.put("home/trips/l.txt", "l");
      expect(await phone.delete("home/trips")).toBe(true);
      if (moment === "before") await phone.flush();
      else {
        let done = false;
        w.indexer.hook = async ({ actor, op, when }) => { if (actor === "laptop" && op === "send" && when === "after" && !done) { done = true; await phone.s5.flush(); } };
      }
      await w.pass(3000);
      L.online = true;
      await settle(w, laptop, phone);
      for (const t of [laptop, phone]) expect(await t.tree()).toEqual({ "home/a.txt": "a", "home/trips/l.txt": "l" });
    }
  });
  // T5.12 d
  test("the files and then the folder deleted in one go: gone on both, and no conflict", async () => {
    const w = new World();
    const { laptop, phone } = await trips(w);
    for (const n of ["1", "2", "3"]) await laptop.put(`home/trips/${n}.txt`, n);
    await settle(w, laptop);
    for (const n of ["1", "2", "3"]) expect(await laptop.delete(`home/trips/${n}.txt`)).toBe(true);
    expect(await laptop.delete("home/trips")).toBe(true);
    await settle(w, laptop, phone);
    for (const t of [laptop, phone]) { expect(await t.tree()).toEqual({ "home/a.txt": "a" }); expect(t.of("conflict")).toEqual([]); }
  });
  // T5.12 c
  test("an upload between the two steps that create a folder", async () => {
    const w = new World();
    const { laptop, phone } = await trips(w);
    const { folders } = (laptop.s5 as any).inside;
    const save = folders.save.bind(folders);
    let n = 0;
    folders.save = async (e: any) => { await save(e); if (++n === 1) { await laptop.fs.getMetadata("home"); await laptop.s5.flush(); await (laptop.s5 as any).inside.uploader.look(); } };
    await laptop.put("home/new/x.txt", "x");
    expect(n).toBeGreaterThan(1);
    await settle(w, laptop, phone);
    for (const t of [laptop, phone]) { expect((await t.tree())["home/new/x.txt"]).toBe("x"); expect(t.of("conflict")).toEqual([]); }
  });

  test("the same folder is known already, and its parent's new version arrives while it is being created here", async () => {
    const w = new World();
    const { laptop, phone } = await trips(w);
    await w.run(phone.fs.createDirectory("home", "new"));
    await phone.flush();
    // The parent's record is listed later than the folder's own.
    const homeKey = (await (laptop.s5 as any).inside.folders.keys("home")).publicKey;
    const newest = [...w.account.objects.values()].filter((o) => { const r = decodeRecord(o.metadata); return r.kind === "registry" && hex(signedEntry(r.entry, fastCrypto).entry.pk) === hex(homeKey); }).sort((a, b) => b.createdAt - a.createdAt)[0];
    Object.assign(w.account.feed.get(newest.id)!, { at: undefined, due: w.clock.time + 8000 });
    await w.pass(1500);
    const { folders, sync, state } = (laptop.s5 as any).inside;
    await w.run(sync.sync());
    expect((await state.all("key")).length).toBe(5); // root, home, archive, trips, new
    const save = folders.save.bind(folders);
    let n = 0;
    folders.save = async (e: any) => { await save(e); if (++n === 1) { await w.clock.sleep(9000); await sync.sync(); } };
    await laptop.put("home/new/l.txt", "l");
    expect(laptop.s5.status().waiting.files).toBe(1);
    await laptop.flush();
    await w.pass(12_000);
    for (const t of [laptop, phone]) expect(await t.tree()).toEqual({ "home/a.txt": "a", "home/trips": null, "home/new/l.txt": "l" });
  });

  test("another device's version of the parent arrives while the same folder is being created here: it is uploaded all the same", async () => {
    const w = new World();
    const { L, laptop, phone } = await trips(w);
    await phone.put("home/new/p.txt", "p");
    await phone.flush();
    await w.pass(3000);
    const { folders, sync } = (laptop.s5 as any).inside;
    const save = folders.save.bind(folders);
    let n = 0;
    // The parent's new version is taken in between the two steps that create the folder.
    folders.save = async (e: any) => { await save(e); if (++n === 1) await sync.sync(); };
    await laptop.put("home/new/l.txt", "l");
    await laptop.flush();
    expect(laptop.s5.status().waiting.folders).toBe(0);
    await w.pass(3000);
    for (const t of [laptop, phone]) expect(await t.tree()).toEqual({ "home/a.txt": "a", "home/trips": null, "home/new/l.txt": "l", "home/new/p.txt": "p" });
    void L;
  });

  // T5.33
  test("two tabs: one deletes the empty folder while the other saves into it", async () => {
    let bothTrue = 0;
    for (let delay = 0; delay < 14; delay++) for (const create of [false, true]) for (const first of ["delete", "put"]) {
      const w = new World();
      const { L, laptop } = await trips(w);
      const second = await L.open();
      await second.tree();
      const slow = async () => { for (let i = 0; i < delay; i++) await new Promise((r) => setImmediate(r)); };
      const del = (async () => { if (first === "put") await slow(); return laptop.fs.delete("home/trips"); })();
      const put = (async () => { if (first === "delete") await slow(); if (create) await second.fs.createDirectory("home/trips", "deep"); else await second.fs.put("home/trips/x.txt", "x"); })();
      const [deleted, error] = await w.run(Promise.all([del, failure(put)]));
      const tree = await laptop.tree();
      const there = create ? "home/trips/deep" in tree : tree["home/trips/x.txt"] === "x";
      if (error === undefined) expect([delay, create, first, there, deleted && !create ? there : true]).toEqual([delay, create, first, true, true]);
      if (!deleted) expect(tree).toHaveProperty(create ? "home/trips/deep" : "home/trips/x.txt");
      if (deleted && !error) bothTrue++; // deleted first, then made again
      expect(await second.tree()).toEqual(tree);
    }
    expect(bothTrue).toBeLessThan(14 * 4);
  }, 60_000);

  test("the other tab saves into the folder at the very last moment before it is removed", async () => {
    const w = new World();
    const { L, laptop } = await trips(w);
    const second = await L.open();
    await second.tree();
    const { folders } = (laptop.s5 as any).inside;
    const save = folders.save.bind(folders);
    let n = 0;
    folders.save = async (e: any) => { if (++n === 1) await second.fs.put("home/trips/x.txt", "x"); return save(e); };
    expect(await laptop.delete("home/trips")).toBe(false);
    expect(await laptop.get("home/trips/x.txt")).toBe("x");
  });

  // T4.15, T4.10
  test("two tabs put twenty files into one folder at once: all there, in few uploads", async () => {
    const w = new World();
    const { L, laptop } = await trips(w);
    const second = await L.open();
    const before = w.indexer.sends.length;
    await w.run(Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? laptop : second).fs.put(`home/n/${i}.txt`, `${i}`))));
    expect(await laptop.list("home/n")).toHaveLength(20);
    await w.run(Promise.all([laptop.s5.flush(), second.s5.flush()]));
    expect(w.indexer.sends.length - before).toBe(1);
    await w.pass(3000);
    expect(await (await w.device("tablet").open()).list("home/n")).toHaveLength(20);
  });

  test("three tabs that save into one folder without a pause: every save succeeds", async () => {
    const w = new World();
    const { L, laptop } = await trips(w);
    const tabs = [laptop, await L.open(), await L.open()];
    await w.run(Promise.all(tabs.map(async (t, n) => { for (let i = 0; i < 25; i++) await t.fs.put(`home/n/${n}-${i}.txt`, `${i}`); })));
    expect(await laptop.list("home/n")).toHaveLength(75);
  }, 30_000);

  // T5.31
  test("ten writers with a folder each, and ten in one folder (D7.8)", async () => {
    const w = new World();
    const tabs = [];
    for (let i = 0; i < 10; i++) tabs.push(await w.device(`host${i}`).open());
    for (const t of tabs) await t.list("home");
    await w.run(Promise.all(tabs.map((t, i) => t.fs.put(`home/host${i}/r0.txt`, "0"))));
    await w.pass(3 * HOUR);
    for (const t of tabs) t.events.length = 0;
    for (let r = 1; r < 4; r++) {
      await w.run(Promise.all(tabs.map(async (t, i) => { await t.fs.put(`home/host${i}/r${r}.txt`, `${r}`); await t.s5.flush(); })));
      await w.pass(MINUTE);
    }
    for (const t of tabs) expect(t.events.filter((e) => ["conflict", "write-superseded", "upload-blocked"].includes(e.type))).toEqual([]);
    expect(await tabs[3].list("home")).toHaveLength(10);
    expect(await tabs[3].list("home/host7")).toHaveLength(4);
    await w.run(Promise.all(tabs.map((t, i) => t.fs.put(`home/all/${i}.txt`, `${i}`))));
    await w.pass(8 * HOUR);
    for (const t of [tabs[0], tabs[9]]) expect(await t.list("home/all")).toHaveLength(10);
  }, 60_000);
});
