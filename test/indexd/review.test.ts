/** Regression tests for the findings of the code review of 2026-12-29 (CR1 to CR14). */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as esbuild from "esbuild";
import { describe, expect, test, vi } from "vitest";
import { CleanupStopped } from "../../src/indexd/gc.js";
import { Connection } from "../../src/indexd/connect.js";
import { bounded, sleep, systemEnv } from "../../src/indexd/env.js";
import { isS5IndexdLocalStorageError, isS5IndexdStorageFullError, isS5IndexdWaitingChangesError } from "../../src/indexd/errors.js";
import { openFolder } from "../../src/indexd/local-store-node.js";
import { decodeRecord, hex } from "../../src/indexd/records.js";
import { bytes, failure, hashOf, text } from "./helpers/core.js";
import { FaultyStorage } from "./helpers/faulty-storage.js";
import { APP, DAY, HOUR, MINUTE, World, type Tab } from "./helpers/person.js";

const MiB = 1024 * 1024;
const inside = (t: Tab) => (t.s5 as any).inside;
const big = (n: number, fill: number) => { const b = bytes(n, fill); b[0] = 0x3c; return b; };

describe("findings of the code review", () => {
  test("CR1: in Node a call that waits keeps the process alive; background timers do not", async () => {
    const env = systemEnv();
    const made: any[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((...a: any[]) => { const t = (real as any)(...a); made.push(t); return t; }) as any);
    try {
      const s = sleep(env, 20);
      expect(made.at(-1).hasRef()).toBe(true);
      const b = bounded(env, 1000, async () => 1);
      expect(made.at(-1).hasRef()).toBe(true);
      env.timer(() => {}, 5);
      expect(made.at(-1).hasRef()).toBe(false);
      await Promise.all([s, b]);
    } finally { spy.mockRestore(); }
  });

  test("CR2: one file that is too large for the account does not stop the others, nor deletes", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    await t.flush();
    await w.run(t.fs.put("home/film.bin", big(30 * MiB, 1)));
    await t.flush();
    await w.pass(HOUR);
    w.account.user.maxBytes = w.indexer.used(w.account) + 72 * MiB;
    await w.run(t.fs.put("home/huge.bin", big(200 * MiB, 2)));
    await t.put("home/small.txt", "small");
    await t.delete("home/film.bin");
    await w.pass(3 * HOUR);
    expect(await t.s5.waiting()).toEqual(["home/huge.bin"]);
    expect(t.s5.status().blocked?.reason).toBe("storage-full");
    expect(isS5IndexdStorageFullError(await w.run(failure(t.s5.flush())))).toBe(true);
  }, 60_000);

  test("CR3: an account full of old versions is cleaned up although nothing was deleted and every upload fails", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await t.flush();
    for (let i = 0; i < 4; i++) { await w.run(t.fs.put("home/doc.bin", big(30 * MiB, i + 1))); await t.flush(); }
    w.account.user.maxBytes = w.indexer.used(w.account) + 24 * MiB;
    await t.put("home/new.txt", "new");
    await w.pass(3 * DAY);
    expect(t.s5.status().waiting.files).toBe(0);
    expect(t.s5.status().storage.full).toBe(false);
  }, 60_000);

  test("CR4: signing out in another tab than the one that was refused does not delete the last copies", async () => {
    const w = new World();
    const d = w.device("laptop");
    const a = await d.open(), b = await d.open();
    await a.put("home/a.txt", "a");
    await a.flush();
    await w.pass(HOUR);
    w.indexer.withdraw(w.user, APP.id);
    await w.run(failure(a.s5.maintain()));
    await a.put("home/b.txt", "b");
    await w.run(failure(a.s5.flush()));
    await a.delete("home/b.txt");
    for (const [pk] of await inside(a).state.all("folder")) await w.run(inside(a).folders.settleUnchanged(pk)); // nothing waits
    await w.pass(10);
    expect(await b.s5.waiting()).toEqual([]);
    expect(isS5IndexdWaitingChangesError(await w.run(failure(b.s5.signOut())))).toBe(true);
    expect(await b.get("home/a.txt")).toBe("a");
  });

  test("CR5: a page that still shows the approval link does not disturb the tab that is connected", async () => {
    const w = new World();
    const d = w.device("laptop");
    const waiting = await d.connect(); // the link is shown, nobody has answered
    expect(waiting.status).toBe("approval-required");
    const t = await d.open();
    for (let i = 0; i < 5; i++) { await t.put("home/a.txt", `${i}`); await w.pass(20 * MINUTE); }
    expect(t.of("upload-blocked")).toEqual([]);
    expect(t.s5.status().waiting.files).toBe(0);
  });
  test("CR5: a tab with the key of an earlier account takes the new one", async () => {
    const w = new World();
    const d = w.device("laptop");
    const a = await d.open(), b = await d.open();
    await a.put("home/a.txt", "a");
    await a.flush();
    await w.pass(HOUR);
    w.indexer.withdraw(w.user, APP.id);
    d.user = w.indexer.user("second account");
    const step = await w.run(a.s5.requestApproval());
    await w.run(step.approved());
    await w.run(a.s5.resolveEmptiedAccount("upload"));
    await b.put("home/b.txt", "b");
    await b.flush();
    expect(b.s5.status().blocked).toBeUndefined();
    await w.pass(3000);
    const phone = w.device("phone");
    phone.user = d.user;
    expect(await (await phone.open()).tree()).toEqual({ "home/a.txt": "a", "home/b.txt": "b" });
  });

  describe("CR8, CR9: one user of a folder at a time", () => {
    const folder = async (work: (f: string) => Promise<void>) => { const f = mkdtempSync(join(tmpdir(), "s5-lock-")); try { await work(f); } finally { rmSync(f, { recursive: true, force: true }); } };
    test("a lock that is just being written counts as held", () => folder(async (f) => {
      const s = await openFolder(f, "x");
      const own = JSON.parse(await readFile(join(f, "lock"), "utf8"));
      await s.close();
      await writeFile(join(f, "lock"), "");
      const later = setTimeout(() => void writeFile(join(f, "lock"), JSON.stringify({ ...own, pid: 1, started: "" })), 300);
      const e: any = await failure(openFolder(f, "x"));
      clearTimeout(later);
      expect(e?.reason).toBe("local-storage-in-use");
    }));
    test("eight processes that start at the same moment: one gets the folder, also over a leftover", () => folder(async (f) => {
      const program = join(f, "program.mjs");
      await esbuild.build({ entryPoints: ["src/indexd/local-store-node.ts"], bundle: true, format: "esm", platform: "node", target: "es2022", outfile: join(f, "store.mjs"), logLevel: "silent" });
      await writeFile(program, `
        import { openFolder } from "./store.mjs";
        while (Date.now() < Number(process.argv[3])) {}
        try { const s = await openFolder(process.argv[2], "x"); await new Promise((r) => setTimeout(r, 1500)); await s.close(); console.log("got it"); } catch (e) { console.log(e.reason ?? e.stack); }`);
      const run = async (at: string) => {
        const start = String(Date.now() + 1200);
        const out = await Promise.all(Array.from({ length: 8 }, () => new Promise<string>((r) => execFile(process.execPath, [program, at, start], (_e, stdout, stderr) => r((stdout + stderr).trim())))));
        return out.sort();
      };
      const one = [...Array(1).fill("got it"), ...Array(7).fill("local-storage-in-use")];
      expect(await run(join(f, "a"))).toEqual(one);
      const b = join(f, "b");
      const s = await openFolder(b, "x");
      const own = JSON.parse(await readFile(join(b, "lock"), "utf8"));
      await s.close();
      await writeFile(join(b, "lock"), JSON.stringify({ ...own, pid: 999999999, started: "1" }));
      expect(await run(b)).toEqual(one);
    }), 60_000);
    test("a worker thread, or a second copy of the library, in the same process does not get it either", () => folder(async (f) => {
      await esbuild.build({ entryPoints: ["src/indexd/local-store-node.ts"], bundle: true, format: "esm", platform: "node", target: "es2022", outfile: join(f, "store.mjs"), logLevel: "silent" });
      const other = await import(/* @vite-ignore */ join(f, "store.mjs"));
      const s = await openFolder(join(f, "a"), "x");
      expect(((await failure(other.openFolder(join(f, "a"), "x"))) as any)?.reason).toBe("local-storage-in-use");
      await s.close();
      await (await other.openFolder(join(f, "a"), "x")).close();
    }), 60_000);
    test("a lock from another container: in use while it is kept alive, taken over when it is not", () => folder(async (f) => {
      const lock = join(f, "lock");
      const foreign = JSON.stringify({ pid: process.pid, started: "1", place: "another container", id: "x" });
      await writeFile(lock, foreign);
      const beat = setInterval(() => void utimes(lock, new Date(), new Date()).catch(() => {}), 200);
      const e: any = await failure(openFolder(f, "x"));
      clearInterval(beat);
      expect(e?.reason).toBe("local-storage-in-use");
      expect(await readFile(lock, "utf8")).toBe(foreign);
      const s = await openFolder(f, "x"); // nobody keeps it alive any more
      expect(await readFile(lock, "utf8")).not.toBe(foreign);
      await s.close();
    }), 60_000);
  });

  test("CR10: a delete that is stored counts as stored, whatever becomes of the figure for the space", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    await t.flush();
    await w.run(t.fs.put("home/film.bin", big(30 * MiB, 1)));
    await t.flush();
    await w.pass(HOUR);
    w.account.user.maxBytes = w.indexer.used(w.account) + 24 * MiB;
    inside(t).uploader.freeable = async () => { throw new Error("cleanup stopped: folder-unreadable"); };
    await t.delete("home/film.bin");
    await t.flush();
    expect(t.s5.status().waiting.folders).toBe(0);
    expect(t.s5.status().storage.freeing).toHaveLength(1); // so that cleanup runs when it is time
  });

  test("CR11: uploaded files make room, by themselves and when the device is full", async () => {
    const w = new World();
    const t = await w.device("laptop", { upload: { everyMs: 5 * MINUTE } }).open();
    for (let i = 0; i < 12; i++) { await w.run(t.fs.put(`home/${i}.bin`, big(30 * MiB, i + 1))); await t.flush(); }
    await w.pass(HOUR);
    const kept = async () => (await inside(t).state.all("file")).reduce((n: number, [, f]: any) => n + f.s, 0);
    expect(await kept()).toBeLessThan(135 * MiB);

    const w2 = new World();
    const d = w2.device("laptop");
    const storage = new FaultyStorage();
    d.storage = storage;
    const u = await d.open();
    await w2.run(u.fs.put("home/old.bin", bytes(200_000, 5)));
    await u.flush();
    await w2.pass(HOUR);
    storage.fullAbove = 250_000;
    await w2.run(u.fs.put("home/new.bin", bytes(180_000, 6)));
    expect(await u.list("home")).toEqual(["new.bin", "old.bin"]);
  }, 60_000);

  test("CR12: the same content saved again and again leaves nothing behind", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    for (let i = 0; i < 20; i++) { await w.run(t.fs.put("home/doc.bin", bytes(50_000, 3))); await w.pass(i % 2 ? 0 : 30_000); }
    const doc = async () => (await inside(t).state.all("file")).find(([, f]: any) => f.s === 50_000)?.[1];
    expect((await doc()).n).toEqual([]);
    await t.delete("home/doc.bin");
    await w.pass(HOUR);
    const left = await doc();
    expect(left === undefined || (left.n.length === 0 && Object.keys(left.r).length === 0 && left.net === 1)).toBe(true);
  });

  test("CR12: the same content saved again at the very moment the notes are cleared stays", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    const { blobs, state } = inside(t);
    const data = bytes(9_000, 4);
    for (let i = 0; i < 150; i++) await blobs.keep(new TextEncoder().encode(`<${i}>`)); // more than are cleared in one step
    const hash = await blobs.keep(data);
    for (let ticks = 0; ticks < 40; ticks++) {
      const clearing = blobs.forgetUnfinished();
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      await Promise.all([clearing, blobs.keep(data)]);
      expect((await state.get("file", hash))?.n?.length ?? 0).toBeGreaterThan(0); // the running save's note, at least
    }
    await blobs.forgetUnfinished();
    expect(await state.get("file", hash)).toBeUndefined();
  });

  test("CR5: an approval is not undone by an attempt with the old key that is still running", async () => {
    let answer!: (p: any) => void;
    const port = (name: string) => ({ name, close: vi.fn() }) as any;
    const link = new Connection(async () => ({ connect: () => new Promise((r) => { answer = r; }), requestApproval: async () => {} }) as any, async () => "aa");
    const first = link.get();
    await vi.waitFor(() => expect(answer).toBeDefined());
    const fresh = port("new"), old = port("old");
    link.use(fresh, "bb");
    answer(old);
    expect((await first as any).name).toBe("new");
    expect((await link.get() as any).name).toBe("new");
    expect(old.close).toHaveBeenCalled();
    expect(fresh.close).not.toHaveBeenCalled();
  });

  test("CR13: every tab gets a typed error with the event", async () => {
    const w = new World();
    const d = w.device("laptop");
    const a = await d.open(), b = await d.open();
    await a.flush();
    w.account.user.maxBytes = w.indexer.used(w.account);
    await a.put("home/a.txt", "a");
    await w.run(failure(a.s5.flush()));
    await w.pass(10);
    for (const t of [a, b]) expect(isS5IndexdStorageFullError((t.of("upload-blocked").at(-1) as any)?.error)).toBe(true);
  });

  test("CR14: a browser bundle needs nothing from Node besides what S5.js needed before", async () => {
    const built = await esbuild.build({
      entryPoints: ["src/exports/indexd.ts"], bundle: true, format: "esm", platform: "browser", target: "es2022",
      write: false, splitting: true, outdir: "unused", external: ["url", "path", "@siafoundation/sia-storage"], logLevel: "silent",
    }).catch((e) => e);
    expect(built.errors?.map((e: any) => e.text)).toEqual([]);
  });
});

/** What an independent check of those fixes found (CK1 to CK11). */
describe("findings of the check of the fixes", () => {
  const folder = async (work: (f: string) => Promise<void>) => { const f = mkdtempSync(join(tmpdir(), "s5-lock-")); try { await work(f); } finally { rmSync(f, { recursive: true, force: true }); } };

  test("CK1: two stores of one folder wait for one lock, and nobody removes another one's", () => folder(async (f) => {
    const s = await openFolder(f, "x");
    const lock = join(f, "lock");
    const own = JSON.parse(await readFile(lock, "utf8"));
    await s.close();
    const other = JSON.stringify({ ...own, pid: 1, started: "", id: "other" }); // process 1 runs
    await writeFile(lock, other);
    const both = await Promise.all([failure(openFolder(f, "x")), failure(openFolder(f, "y"))]);
    expect(both.map((e: any) => e?.reason)).toEqual(["local-storage-in-use", "local-storage-in-use"]);
    expect(await readFile(lock, "utf8")).toBe(other);
  }));

  test("CK5: whoever has lost the folder to another process stores nothing any more, and says so", () => folder(async (f) => {
    const s = await openFolder(f, "x");
    expect(await s.commit([], [["a", bytes(10, 1)]])).toBe(true);
    const lock = join(f, "lock");
    const other = JSON.stringify({ ...JSON.parse(await readFile(lock, "utf8")), id: "other" });
    await writeFile(lock, other);
    expect(isS5IndexdLocalStorageError(await failure(s.commit([], [["b", bytes(10, 2)]])))).toBe(true);
    await s.close();
    expect(await readFile(lock, "utf8")).toBe(other);
  }));

  test("CK2: a wrong clock does not make this device forget that the approval was withdrawn", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await t.put("home/a.txt", "a");
    await t.flush();
    await w.pass(HOUR);
    w.indexer.withdraw(w.user, APP.id);
    await t.put("home/b.txt", "b");
    await w.run(failure(t.s5.flush()));
    expect(t.s5.status().blocked?.reason).toBe("approval-withdrawn");
    await w.run(inside(t).uploader.block("clock"));
    await w.run(inside(t).uploader.reload());
    expect(inside(t).blobs.frozen).toBe(true);
    await t.delete("home/b.txt");
    for (const [pk] of await inside(t).state.all("folder")) await w.run(inside(t).folders.settleUnchanged(pk));
    expect(isS5IndexdWaitingChangesError(await w.run(failure(t.s5.signOut())))).toBe(true);
  });

  for (const why of ["the approval was withdrawn, and nobody has noticed", "there is no connection"]) {
    test(`CK3: a full device gives up no copy while ${why}`, async () => {
      const w = new World();
      const d = w.device("laptop");
      const storage = new FaultyStorage();
      d.storage = storage;
      const t = await d.open();
      await w.run(t.fs.put("home/old.bin", bytes(200_000, 5)));
      await t.put("home/a/a.txt", "a");
      await t.flush();
      await w.pass(HOUR);
      if (why.startsWith("the approval")) w.indexer.withdraw(w.user, APP.id); else d.online = false;
      storage.fullAbove = 250_000;
      expect(isS5IndexdLocalStorageError(await w.run(failure(t.fs.put("home/new.bin", bytes(300_000, 6)))))).toBe(true);
      expect((await w.run(t.fs.get("home/old.bin")) as Uint8Array).length).toBe(200_000);
      expect(await t.get("home/a/a.txt")).toBe("a");
    });
  }
  test("CK3: listings stay when a full device makes room", async () => {
    const w = new World();
    const d = w.device("laptop");
    const storage = new FaultyStorage();
    d.storage = storage;
    const t = await d.open();
    await w.run(t.fs.put("home/old.bin", bytes(200_000, 5)));
    await t.put("home/a/a.txt", "a");
    await t.flush();
    await w.pass(HOUR);
    storage.fullAbove = 250_000;
    await w.run(t.fs.put("home/new.bin", bytes(180_000, 6)));
    d.online = false;
    expect(await t.list("home")).toEqual(["a", "new.bin", "old.bin"]);
    expect(await t.list("home/a")).toEqual(["a.txt"]);
  });

  test("CK4: the entry can be bundled for older targets and other formats too", async () => {
    for (const o of [{ format: "esm", target: "es2020", platform: "browser" }, { format: "iife", target: "es2022", platform: "browser" }, { format: "cjs", target: "node20", platform: "node" }] as const) {
      const built = await esbuild.build({ entryPoints: ["src/indexd/local-store-node.ts"], bundle: true, write: false, logLevel: "silent", ...o }).catch((e) => e);
      expect([o.format, built.errors?.map((e: any) => e.text)]).toEqual([o.format, []]);
    }
  });

  test("CK6: a large file that does not fit does not stop another large one that does", async () => {
    const w = new World();
    const t = await w.device("laptop", { autoMaintain: false }).open();
    await t.flush();
    w.account.user.maxBytes = w.indexer.used(w.account) + 230 * MiB;
    await w.run(t.fs.put("home/huge.bin", big(240 * MiB, 1)));
    await w.run(t.fs.put("home/large.bin", big(130 * MiB, 2)));
    await w.pass(3 * HOUR);
    expect(await t.s5.waiting()).toEqual(["home/huge.bin"]);
    expect(t.s5.status().blocked?.reason).toBe("storage-full");
  }, 60_000);

  test("CK7: content that is gone for good comes back when it is saved under another name", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await t.put("home/a.txt", "the text");
    await t.flush();
    await w.pass(DAY);
    const hash = hashOf(text("the text"));
    for (const [id, o] of w.account.objects) { const r = decodeRecord(o.metadata); if (r.kind === "blob" && hex(r.hash) === hash) await w.run(inside(t).sync.port.remove(id)); }
    await w.run(inside(t).state.transact(async (tx: any) => { tx.delete("file", hash); tx.delete("data", hash); }));
    await w.pass(MINUTE);
    expect(await w.run(failure(t.fs.get("home/a.txt")))).toBeDefined();
    const e: any = await w.run(failure(inside(t).blobs.read(hash)));
    expect(e?.message).toMatch(/another name/);
    await t.put("home/b.txt", "the text");
    await t.flush();
    expect(await t.get("home/a.txt")).toBe("the text");
    expect(await (await w.device("phone").open()).get("home/a.txt")).toBe("the text");
  });

  test("CK8: an approval that comes while the key is being read counts, and nothing waits for itself", async () => {
    let key!: (k: string) => void;
    const made: string[] = [];
    const port = (name: string) => ({ name, close() { this.closed = true; }, closed: false }) as any;
    let current = () => new Promise<string>((r) => { key = r; });
    const link = new Connection(async () => ({ connect: async (k: Uint8Array) => { made.push(hex(k)); return port(hex(k)); }, requestApproval: async () => {} }) as any, () => current());
    const first = link.get();
    const fresh = port("new");
    link.use(fresh, "bb");
    key("aa");
    expect(await first).toBe(fresh);
    expect(fresh.closed).toBe(false);
    link.doubt();
    const second = link.get();
    link.use(fresh, "bb");
    link.doubt();
    key("aa");
    current = async () => "bb";
    const done = await Promise.race([second, new Promise((r) => setTimeout(() => r("never"), 500))]);
    expect(done).toBe(fresh);
    expect(await link.get()).toBe(fresh);
  });

  test("CK9: cleanup that cannot do anything is not tried all day", async () => {
    for (const auto of [false, true]) {
      const w = new World();
      const t = await w.device("laptop", { autoMaintain: auto }).open();
      await t.flush();
      await w.run(t.fs.put("home/film.bin", big(30 * MiB, 1)));
      await t.flush();
      await w.pass(HOUR);
      w.account.user.maxBytes = w.indexer.used(w.account) + 24 * MiB;
      await t.put("home/new.bin", "n".repeat(100));
      await t.delete("home/film.bin");
      await w.pass(2 * HOUR);
      if (auto) {
        const make = inside(t).collector;
        inside(t).collector = (floor: number) => Object.assign(make(floor), { sweep: async () => { throw new CleanupStopped("folder-unreadable"); } });
      }
      let requests = 0;
      w.indexer.hook = ({ when }) => { if (when === "before") requests++; };
      await w.pass(DAY);
      requests = 0;
      t.events.length = 0;
      await w.pass(DAY);
      expect(requests).toBeLessThan(200); // the hourly attempt to upload is among them
      expect(t.of("cleanup-stopped").length).toBeLessThan(8);
      if (auto) expect(t.of("cleanup-stopped").length).toBeGreaterThan(0);
    }
  }, 60_000);

  test("CK10: after cleanup the storage does not count as full any more, although nothing waits", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await t.flush();
    await w.run(t.fs.put("home/film.bin", big(30 * MiB, 1)));
    await t.flush();
    await w.pass(HOUR);
    w.account.user.maxBytes = w.indexer.used(w.account) + 24 * MiB;
    await t.delete("home/film.bin");
    await w.run(failure(t.s5.flush()));
    expect(t.s5.status().storage.full).toBe(true);
    await w.pass(3 * DAY);
    expect(t.s5.status().waiting.folders).toBe(0);
    expect(t.s5.status().storage.full).toBe(false);
  });

  test("CK11: close() ends the requests that are running", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await w.pass(HOUR);
    w.indexer.hook = () => new Promise(() => {}); // no answer to anything
    let ended = false;
    void inside(t).sync.port.account().catch(() => {}).then(() => { ended = true; });
    await w.pass(10);
    await t.s5.close();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(ended).toBe(true);
  });
});
