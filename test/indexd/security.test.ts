/** The findings of the security review of 2026-12-30 (SR1 to SR6), and SR7, found while fixing them. */
import { inspect } from "node:util";
import { appendFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { FS5 } from "../../src/fs/fs5.js";
import { isS5IndexdLocalStorageError, isS5IndexerUnavailableError, PortError, publicError } from "../../src/indexd/errors.js";
import { LocalState, MemoryStore } from "../../src/indexd/local-store.js";
import { openFolder } from "../../src/indexd/local-store-node.js";
import { BoundedPort } from "../../src/indexd/sync.js";
import { JSCryptoImplementation } from "../../src/api/crypto/js.js";
import { SMALL_PROFILE } from "../../src/indexd/assumed.js";
import { encodeBlobRecord, unhex } from "../../src/indexd/records.js";
import { bytes, device, failure, hashOf, text, world } from "./helpers/core.js";
import { APP, World } from "./helpers/person.js";

const inside = (t: any) => t.s5.inside;

describe("SR1, SR4: only addresses that are what they seem", () => {
  const offered = async (url: string, options: object = {}) => {
    const w = new World();
    const d = w.device("laptop", options);
    const make = d.connector.bind(d);
    d.connector = (...a) => { const c = make(...a); return { ...c, requestApproval: async (s?: AbortSignal) => ({ ...(await c.requestApproval(s)), url }) }; };
    return d.connect().then((r) => (r.status === "approval-required" ? r.approvalUrl : r.status), (e) => e);
  };
  test("an approval link that is not https is not handed to the app, and not repeated in the error", async () => {
    for (const bad of ["javascript:alert(document.cookie)//https://sia.storage", " JavaScript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd", "http://sia.storage/connect/1", "https://user:pw@sia.storage/", "//sia.storage/x", "", undefined as any]) {
      const e = await offered(bad);
      expect(isS5IndexerUnavailableError(e), String(bad)).toBe(true);
      expect(`${e.message} ${e.indexerText}`).not.toMatch(/alert|passwd|user:pw|script>/i);
    }
    expect(await offered("https://approve.sia.storage/connect/1?x=2")).toBe("https://approve.sia.storage/connect/1?x=2");
  });
  test("http only between an indexer on this machine and its own page", async () => {
    expect(await offered("http://localhost:9982/connect/1", { indexerUrl: "http://127.0.0.1:9982" })).toBe("http://localhost:9982/connect/1");
    expect(isS5IndexerUnavailableError(await offered("http://evil.example/1", { indexerUrl: "http://127.0.0.1:9982" }))).toBe(true);
    expect(isS5IndexerUnavailableError(await offered("http://localhost:9982/connect/1"))).toBe(true);
  });
  test("the indexer's and the app's own addresses", async () => {
    const w = new World();
    const go = (o: object) => failure(w.device("laptop").connect(o));
    for (const bad of ["http://sia.storage", "ftp://sia.storage", "javascript:alert(1)", "https://me:pw@sia.storage", "http://localhost.evil.example", "http://10.0.0.1"]) {
      const e: any = await go({ indexerUrl: bad });
      expect(e, bad).toBeInstanceOf(TypeError);
      expect(e.message).toContain("indexerUrl");
      expect(e.message).not.toContain("me:pw");
      for (const field of ["serviceUrl", "logoUrl", "callbackUrl"]) expect(((await go({ app: { ...APP, [field]: bad } })) as any)?.message, `${field} ${bad}`).toContain(field);
    }
    for (const good of ["http://localhost:9982", "http://127.0.0.1:9982", "http://[::1]:9982", "https://indexer.example"]) expect(await go({ indexerUrl: good }), good).toBeUndefined();
  });
});

describe("SR2: what is kept on the device is bound to its place", () => {
  test("a sealed item copied over another one is damaged, not believed", async () => {
    const w = new World();
    const store = new MemoryStore();
    const state = await LocalState.open(store, new Uint8Array(32).fill(7), new JSCryptoImplementation(), w.device("x").surroundings.env(), () => {});
    state.useArea("a");
    await state.transact(async (tx) => {
      tx.put("meta", "door", { appKey: "good" });
      tx.put("meta", "other", { appKey: "bad" });
      tx.putBytes("data", "11", new TextEncoder().encode(JSON.stringify({ n: "door", v: { appKey: "from a file" } })));
    });
    const keys = [...store.items.keys()];
    const metas = keys.filter((k) => k.startsWith("a/meta/")), data = keys.find((k) => k.startsWith("a/data/"))!;
    const before = new Map(store.items);
    for (const from of [data, metas[0], metas[1]]) for (const to of metas) {
      if (from === to) continue;
      for (const [k, v] of before) store.items.set(k, v);
      store.items.set(to, before.get(from)!);
      const seen = await Promise.all(["door", "other"].map((n) => state.get("meta", n).catch((e) => e)));
      expect(seen.filter((x) => isS5IndexdLocalStorageError(x) && x.reason === "damaged")).toHaveLength(1);
      expect(isS5IndexdLocalStorageError(await failure(state.all("meta")))).toBe(true);
      expect(JSON.stringify(seen)).not.toContain("from a file");
    }
    // The same item in the part of another account.
    for (const [k, v] of before) store.items.set(k, v);
    for (const k of metas) store.items.set(k.replace("a/", "b/"), before.get(k)!);
    expect(isS5IndexdLocalStorageError(await failure(state.all("meta", "b")))).toBe(true);
    expect(await state.get("meta", "door")).toEqual({ appKey: "good" });
  });
});

describe("SR3, SR7: the folder in Node", () => {
  const folder = async (work: (f: string) => Promise<void>) => { const f = await mkdtemp(join(tmpdir(), "s5-sec-")); try { await work(f); } finally { await rm(f, { recursive: true, force: true }); } };
  const line = (entries: unknown) => { const json = JSON.stringify(entries); return `${createHash("sha256").update(json).digest("hex").slice(0, 16)} ${json}\n`; };
  const large = bytes(20_000, 1);

  test.runIf(process.platform !== "win32")("nobody else on the computer can read it", () => folder(async (f) => {
    const old = process.umask(0o022);
    try {
      const at = join(f, "new", "store");
      const s = await openFolder(at, "x");
      await s.commit([], [["a", bytes(10, 1)], ["b", large]]);
      const mode = async (p: string) => ((await stat(p)).mode & 0o777).toString(8);
      expect([await mode(at), await mode(join(at, "x")), await mode(join(at, "x", "data"))]).toEqual(["700", "700", "700"]);
      const files = [join(at, "lock"), join(at, "x", "log"), ...(await readdir(join(at, "x", "data"))).map((n) => join(at, "x", "data", n))];
      expect(files).toHaveLength(3);
      for (const p of files) expect([p, await mode(p)]).toEqual([p, "600"]);
      // Written anew when it is mostly history.
      for (let i = 0; i < 1300; i++) await s.commit([], [["a", bytes(4000, i & 255)]]);
      expect((await stat(join(at, "x", "log"))).size).toBeLessThan(5_000_000);
      expect(await mode(join(at, "x", "log"))).toBe("600");
      await s.close();
    } finally { process.umask(old); }
  }), 60_000);

  test("a log that names a file outside is refused, and nothing outside is touched", () => folder(async (f) => {
    const outside = join(f, "precious.txt");
    await writeFile(outside, "precious");
    for (const file of ["../../../precious.txt", outside, "..", "", "A".repeat(32), 5, null]) {
      const at = join(f, `s-${Math.random()}`);
      const s = await openFolder(at, "x");
      await s.commit([], [["a", large]]);
      await s.close();
      await appendFile(join(at, "x", "log"), line([["a", "stamp", { file }]]));
      const e: any = await failure(openFolder(at, "x"));
      expect([file, isS5IndexdLocalStorageError(e) && e.reason]).toEqual([file, "damaged"]);
      expect(await readFile(outside, "utf8")).toBe("precious");
    }
    for (const bad of [{}, [1], [["a"]], [["a", "s", {}]], [["a", 1, null]], [["a", "s", { inline: 5 }]]]) {
      const at = join(f, `s-${Math.random()}`);
      await (await openFolder(at, "x")).close();
      await appendFile(join(at, "x", "log"), line(bad));
      expect([bad, ((await failure(openFolder(at, "x"))) as any)?.reason]).toEqual([bad, "damaged"]);
    }
  }), 60_000);

  test("links in place of its folders and files are not followed; unknown files that are not its own stay", () => folder(async (f) => {
    const outside = join(f, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "a".repeat(32)), "precious");
    for (const what of ["x", "x/data", "x/log"]) {
      const at = join(f, `s-${Math.random()}`);
      await mkdir(at);
      if (what !== "x") await mkdir(join(at, "x"));
      await symlink(what === "x/log" ? join(outside, "a".repeat(32)) : outside, join(at, what));
      expect([what, ((await failure(openFolder(at, "x"))) as any)?.reason]).toEqual([what, "damaged"]);
      expect(await readFile(join(outside, "a".repeat(32)), "utf8")).toBe("precious");
      expect(await readdir(outside)).toEqual(["a".repeat(32)]);
    }
    const at = join(f, "own");
    await (await openFolder(at, "x")).close();
    await writeFile(join(at, "x", "data", "notes.txt"), "mine");
    await writeFile(join(at, "x", "data", "b".repeat(32)), "left by a crash");
    await (await openFolder(at, "x")).close();
    expect(await readdir(join(at, "x", "data"))).toEqual(["notes.txt"]);
  }), 60_000);

  test("SR7: a lock that cannot be read for a moment is not a lost one", () => folder(async (f) => {
    const s = await openFolder(f, "x");
    const lock = join(f, "lock");
    const own = await readFile(lock, "utf8");
    await rm(lock);
    await mkdir(lock); // reading it fails, but not because it is gone
    expect(isS5IndexdLocalStorageError(await failure(s.commit([], [["a", bytes(10, 1)]])))).toBe(true);
    await rm(lock, { recursive: true });
    await writeFile(lock, own);
    expect(await s.commit([], [["a", bytes(10, 1)]])).toBe(true);
    await s.close();
    expect((await readdir(f)).includes("lock")).toBe(false);
  }));
  test("SR7: ... and the same when it is overtaken while it writes", () => folder(async (f) => {
    const s = await openFolder(f, "x");
    await s.commit([], [["a", bytes(10, 1)]]);
    const lock = join(f, "lock"), log = join(f, "x", "log");
    const other = JSON.stringify({ ...JSON.parse(await readFile(lock, "utf8")), id: "other" });
    const before = await readFile(log, "utf8");
    const saving = failure(s.commit([], Array.from({ length: 40 }, (_, i): [string, Uint8Array] => [`k${i}`, bytes(1_000_000, i)])));
    while (!(await readdir(join(f, "x", "data"))).length) await new Promise((r) => setTimeout(r, 1));
    await writeFile(lock, other);
    expect(isS5IndexdLocalStorageError(await saving)).toBe(true);
    expect(await readFile(log, "utf8")).toBe(before);
    await s.close();
    expect(await readFile(lock, "utf8")).toBe(other);
  }), 60_000);
  test("SR7: whoever has lost the folder in the middle of a write shortens and removes nothing of the other one's", () => folder(async (f) => {
    const s = await openFolder(f, "x");
    await s.commit([], [["a", bytes(10, 1)]]);
    const lock = join(f, "lock"), log = join(f, "x", "log");
    const other = JSON.stringify({ ...JSON.parse(await readFile(lock, "utf8")), id: "other" });
    const theirs = line([["theirs", "s", { inline: "AAAA" }]]);
    await writeFile(lock, other);
    await appendFile(log, theirs);
    expect(isS5IndexdLocalStorageError(await failure(s.commit([], [["b", large]])))).toBe(true);
    expect(isS5IndexdLocalStorageError(await failure(s.commit([], [["c", bytes(10, 2)]])))).toBe(true);
    expect((await readFile(log, "utf8")).endsWith(theirs)).toBe(true);
    await failure(s.destroy());
    expect((await readFile(log, "utf8")).endsWith(theirs)).toBe(true);
    expect((await lstat(lock)).isFile()).toBe(true);
  }));
});

describe("SR5: an indexer whose listing never ends", () => {
  test("is given up, with little in memory", async () => {
    const w = new World();
    let pages = 0;
    const page = (after: any, limit: number) => { pages++; const at = after?.at ?? 0; return Array.from({ length: limit }, (_, i) => ({ id: `${i}`.padStart(64, "0"), at: at + i + 1, deleted: true })); };
    const port = new BoundedPort(w.device("x").surroundings.env(), { get: async () => ({ list: async (a: any, l: number) => page(a, l), listSlabs: async (a: any, l: number) => page(a, l) }) as any }, 5000, 7000);
    expect(((await w.run(failure(port.listAll()))) as any)?.kind).toBe("unavailable");
    expect(((await w.run(failure(port.listAllSlabs()))) as any)?.kind).toBe("unavailable");
    expect(pages).toBeLessThan(30);
    // Pages that lead back.
    pages = 0;
    const back = new BoundedPort(w.device("x").surroundings.env(), { get: async () => ({ list: async (_: any, l: number) => page({ at: 1000 - pages * 10 }, l) }) as any });
    expect(((await w.run(failure(back.listAll()))) as any)?.kind).toBe("unavailable");
    expect(pages).toBeLessThan(5);
  });
});

// Delete lines stay in the feed for ever. If they counted, a new device could never connect to an old account.
describe("SR9: an account that is only old is not refused", () => {
  const blob = (n: number) => { const data = text(`<${n}>`); return { data, metadata: encodeBlobRecord(unhex(hashOf(data)), data.length) }; };
  async function old(maxLines: number) {
    const w = world();
    const a = await device(w, "a", { maxLines });
    const p = a.sync.port;
    const store = async (n: number) => { const [o] = await w.run(p.send([blob(n)], SMALL_PROFILE, 60_000)); await w.run(p.pin(o)); return o.id; };
    const kept = await store(-1), known = await store(-2);
    await w.clock.advance(3000);
    const away = await device(w, "away", { maxLines });
    await w.run(away.sync.settle());
    for (let i = 0; i < 1300; i++) await w.run(p.remove(await store(i)));
    await w.run(p.remove(known));
    await w.clock.advance(3000);
    return { w, a, away, kept, known, store };
  }
  test("a new device sees what is there, one that was away learns what has gone, and cleanup can look at the slabs", async () => {
    const { w, away, kept, known, store } = await old(1000);
    const objects = async (d: any) => (await d.state.all("obj")).map(([id]: [string]) => id);
    const fresh = await device(w, "new", { maxLines: 1000 });
    await w.run(fresh.sync.settle());
    expect(await objects(fresh)).toEqual([kept]);
    expect(await objects(away)).toEqual(expect.arrayContaining([kept, known]));
    await w.run(away.sync.sync());
    expect(await objects(away)).toEqual([kept]);
    expect((await w.run(fresh.sync.port.listAllSlabs())).map((e) => e.id)).toEqual([kept]);
    expect(await w.run(fresh.sync.port.lists(known))).toBe(true); // its delete line: ordinary cleanup, not an emptied account
    expect(await w.run(fresh.sync.port.lists("00".repeat(32)))).toBe(false);
    // From here on only what is new is asked for.
    let pages = 0;
    w.indexer.hook = ({ op, when }) => { if (op === "list" && when === "before") pages++; };
    const next = await store(5000);
    await w.clock.advance(3000);
    await w.run(fresh.sync.sync());
    expect(pages).toBe(1);
    expect(await objects(fresh)).toEqual(expect.arrayContaining([kept, next]));
  }, 60_000);
  test("an object that is deleted while the pages are read is gone", async () => {
    const w = world();
    const id = "aa".repeat(32), line = (i: number) => ({ id: `${i}`.padStart(64, "0"), at: i + 1, deleted: true });
    const live = { id, at: 0, deleted: false, object: { size: 1, metadata: blob(1).metadata, createdAt: 0 }, slabs: [{ slab: "s", length: 1, slabBytes: 1 }] };
    const first = [live, ...Array.from({ length: 499 }, (_, i) => line(i))], second = [line(600), { id, at: 700, deleted: true }];
    const list = async (after: any) => (after ? second : first);
    const port = new BoundedPort((await device(w, "x")).surroundings.env(), { get: async () => ({ list, listSlabs: list }) as any }, 600);
    const seen = await w.run(port.listAll(undefined, undefined, async () => () => false));
    expect(seen.lines.filter((e) => e.id === id).map((e) => e.deleted)).toEqual([false, true]);
    expect(seen.last).toMatchObject({ id, at: 700 });
    expect(await w.run(port.listAllSlabs())).toEqual([]);
  });
});

describe("SR6: smaller points", () => {
  test("the indexer's text is cut to a length and to one line", () => {
    const e: any = publicError(new PortError("unavailable", `first\r\nsecond\u001b[31m\u0000${"x".repeat(100_000)}`));
    expect(e.indexerText.length).toBeLessThanOrEqual(500);
    expect(e.indexerText).toMatch(/^first second \[31m x/);
  });
  test("SR8: work behind the app that fails is no unhandled rejection, and is not tried again without a pause", async () => {
    const seen: unknown[] = [];
    const on = (e: unknown) => void seen.push(e);
    process.on("unhandledRejection", on);
    try {
      const w = new World();
      const t = await w.device("laptop").open();
      await t.put("home/a.txt", "a");
      const { uploader, folders } = inside(t);
      const view = folders.view;
      folders.view = async () => { throw new Error("planted"); };
      uploader.tab.opened.set("00", undefined);
      uploader.receive({ t: "keys", keys: ["00"] });
      let tries = 0;
      const reload = uploader.reload;
      uploader.reload = async () => { tries++; throw new Error("planted"); };
      t.device.surroundings.hide();
      await w.pass(10 * 60_000);
      await new Promise((r) => setImmediate(r));
      expect(seen).toEqual([]);
      expect(tries).toBeGreaterThan(3);
      expect(tries).toBeLessThan(30);
      folders.view = view; // and once the storage works again, so does everything else
      uploader.reload = reload;
      await w.pass(20 * 60_000);
      expect(t.s5.status().waiting.files).toBe(0);
    } finally { process.off("unhandledRejection", on); }
  });
  test("the user's keys are not on the file system object, whichever way one looks", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    const fs: any = t.fs;
    expect(fs).toBeInstanceOf(FS5);
    expect(fs.identity).toBeUndefined();
    expect("identity" in fs).toBe(false);
    expect(Object.getOwnPropertyDescriptor(fs, "identity")).toBeUndefined();
    expect(Reflect.ownKeys(fs)).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(fs, "api")).toBeUndefined();
    expect(() => { "use strict"; fs.get = 1; }).toThrow();
    expect(() => Object.defineProperty(fs, "get", { value: 1 })).toThrow();
    for (const o of [t.s5, fs]) expect(inspect(o, { depth: 10, showHidden: false })).not.toMatch(/appKey|Uint8Array|identity|phrase/i);
    expect(JSON.stringify(t.s5)).not.toMatch(/appKey|identity/);
  });
});
