/**
 * The device's storage in Node: a folder the app names (D5.2). Loaded with a dynamic import, so that
 * no browser build contains `node:fs`.
 *
 *   <folder>/lock            the process that uses it
 *   <folder>/<name>/log      one line for each commit: checksum, then what was written
 *   <folder>/<name>/data/*   contents of more than 4 KiB, one file each
 *
 * A commit first writes its large contents (and flushes them), then appends ONE line (and flushes it).
 * That line is the commit: a line that was cut off by a crash has a wrong checksum and never happened.
 */
import type { FileHandle } from "node:fs/promises";
import { S5IndexdEnvironmentError, S5IndexdLocalStorageError } from "./errors.js";
import type { LocalStore, StoredItem } from "./local-store.js";

/**
 * Node's own modules, by a name the bundler cannot see, and only when a folder is opened. With an
 * ordinary import a browser bundle would fail over them, although a browser never gets here (CR14),
 * and with `await` at the top of this file it would fail for older targets (CK4).
 */
const node = (name: string): Promise<any> => import(/* webpackIgnore: true */ /* @vite-ignore */ `node:${name}`);
type Fs = typeof import("node:fs/promises");
let createHash: typeof import("node:crypto").createHash, randomBytes: typeof import("node:crypto").randomBytes;
let open: Fs["open"], link: Fs["link"], lstat: Fs["lstat"], mkdir: Fs["mkdir"], readFile: Fs["readFile"], readdir: Fs["readdir"], readlink: Fs["readlink"], rename: Fs["rename"];
let rm: Fs["rm"], stat: Fs["stat"], truncate: Fs["truncate"], unlink: Fs["unlink"], utimes: Fs["utimes"], writeFile: Fs["writeFile"];
let join: typeof import("node:path").join, resolve: typeof import("node:path").resolve;
let hostname: typeof import("node:os").hostname;
async function loadNode(): Promise<void> {
  ({ createHash, randomBytes } = await node("crypto"));
  ({ open, link, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, truncate, unlink, utimes, writeFile } = await node("fs/promises"));
  ({ join, resolve } = await node("path"));
  ({ hostname } = await node("os"));
}

const INLINE_MAX = 4096;
const COMPACT_FROM = 4 * 1024 * 1024;

type Where = { inline: string } | { file: string };
type Line = Array<[key: string, stamp: string, where: Where | null]>;
interface Item { stamp: string; where: Where }

const failed = (e: any): Error =>
  e instanceof S5IndexdLocalStorageError ? e : new S5IndexdLocalStorageError(e?.code === "ENOSPC" || e?.code === "EDQUOT" ? "full" : "unavailable", String(e?.message ?? e));
const checksum = (json: string) => createHash("sha256").update(json).digest("hex").slice(0, 16);
const encode = (line: Line) => { const json = JSON.stringify(line); return Buffer.from(`${checksum(json)} ${json}\n`); };

/** Names of the files in `data`. Nothing else is ever read or removed there. */
const OWN_FILE = /^[0-9a-f]{32}$/;
/** One line of the log. Its checksum protects against a crash, not against somebody who has changed it. */
function lineOf(json: string): Line {
  let line: any;
  try { line = JSON.parse(json); } catch { /* below */ }
  const isWhere = (w: any) => w === null || (typeof w === "object" && (typeof w.inline === "string" || (typeof w.file === "string" && OWN_FILE.test(w.file))));
  if (!Array.isArray(line) || !line.every((e) => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string" && e[2] !== undefined && isWhere(e[2]))) throw new S5IndexdLocalStorageError("damaged", "a line of the log is not one of ours");
  return line;
}
async function mustBe(what: "folder" | "file", path: string): Promise<void> {
  const is = await lstat(path).catch((e) => { if (e?.code === "ENOENT") return undefined; throw e; });
  if (is && !(what === "folder" ? is.isDirectory() : is.isFile())) throw new S5IndexdLocalStorageError("damaged", `${path} is not a ${what}`);
}

async function flushFolder(path: string): Promise<void> {
  if (process.platform === "win32") return; // Windows cannot open folders, and does not need it
  const d = await open(path, "r");
  try { await d.sync(); } finally { await d.close(); }
}

export class FolderStore implements LocalStore {
  private readonly items = new Map<string, Item>();
  private log!: FileHandle;
  private length = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** Another process has the folder now, and our part of the lock is still to be given back. */
  private lost = false;
  private constructor(private readonly folder: string, private readonly lock: Pick<Held, "isMine" | "release">) {}

  static async open(folder: string, lock: Held): Promise<FolderStore> {
    const s = new FolderStore(folder, lock);
    try {
      // What is here is read, shortened and removed. A link in its place would do that to somebody else's files (SR3).
      for (const path of [folder, join(folder, "data")]) {
        await mustBe("folder", path);
        await mkdir(path, { recursive: true, mode: 0o700 });
      }
      await mustBe("file", join(folder, "log"));
      const bytes = await readFile(join(folder, "log")).catch((e) => { if (e.code === "ENOENT") return Buffer.alloc(0); throw e; });
      let at = 0;
      while (at < bytes.length) {
        const end = bytes.indexOf(10, at);
        const line = end < 0 ? "" : bytes.toString("utf8", at, end);
        const json = line.slice(17);
        if (end < 0 || checksum(json) !== line.slice(0, 16)) break;
        for (const [key, stamp, where] of lineOf(json)) where ? s.items.set(key, { stamp, where }) : s.items.delete(key);
        at = end + 1;
      }
      // Only the last line can be cut off by a crash. Damage before that is something else: say so.
      if (at < bytes.length && bytes.indexOf(10, at) >= 0 && bytes.indexOf(10, at) < bytes.length - 1) {
        throw new S5IndexdLocalStorageError("damaged", `line at byte ${at} of ${join(folder, "log")}`);
      }
      // Cut the rest off, or the next line would be appended to it.
      if (at < bytes.length) await truncate(join(folder, "log"), at);
      s.length = at;
      s.log = await open(join(folder, "log"), "a", 0o600);
      const used = new Set([...s.items.values()].flatMap((i) => ("file" in i.where ? [i.where.file] : [])));
      for (const f of await readdir(join(folder, "data"))) if (OWN_FILE.test(f) && !used.has(f)) await unlink(join(folder, "data", f)).catch(() => {});
      return s;
    } catch (e) { throw failed(e); }
  }

  async get(key: string): Promise<StoredItem | undefined> {
    for (;;) {
      const item = this.items.get(key);
      if (!item) return undefined;
      const { stamp, where } = item;
      if ("inline" in where) return { stamp, value: new Uint8Array(Buffer.from(where.inline, "base64")) };
      try {
        return { stamp, value: new Uint8Array(await readFile(join(this.folder, "data", where.file))) };
      } catch (e: any) {
        if (e?.code === "ENOENT" && this.items.get(key) !== item) continue; // replaced while we looked
        throw e?.code === "ENOENT" ? new S5IndexdLocalStorageError("damaged", where.file) : failed(e);
      }
    }
  }
  async keys(prefix: string): Promise<string[]> { return [...this.items.keys()].filter((k) => k.startsWith(prefix)); }

  commit(expected: ReadonlyArray<readonly [string, string | undefined]>, writes: ReadonlyArray<readonly [string, Uint8Array | undefined]>): Promise<boolean> {
    const run = this.tail.then(() => this.write(expected, writes));
    this.tail = run.catch(() => {});
    return run;
  }
  private async write(expected: ReadonlyArray<readonly [string, string | undefined]>, writes: ReadonlyArray<readonly [string, Uint8Array | undefined]>): Promise<boolean> {
    if (this.closed) throw new S5IndexdLocalStorageError("unavailable", "closed");
    for (const [key, stamp] of expected) if (this.items.get(key)?.stamp !== stamp) return false;
    const files: string[] = [];
    try {
      await this.stillMine();
      const line: Line = [];
      for (const [key, value] of writes) {
        const stamp = randomBytes(9).toString("base64");
        if (value === undefined) line.push([key, stamp, null]);
        else if (value.length <= INLINE_MAX) line.push([key, stamp, { inline: Buffer.from(value).toString("base64") }]);
        else {
          const file = randomBytes(16).toString("hex");
          files.push(file);
          const f = await open(join(this.folder, "data", file), "wx", 0o600);
          try { await f.writeFile(value); await f.sync(); } finally { await f.close(); }
          line.push([key, stamp, { file }]);
        }
      }
      if (files.length) await flushFolder(join(this.folder, "data"));
      const bytes = encode(line);
      await this.stillMine(); // the large contents may have taken a while
      try {
        await this.log.appendFile(bytes);
        await this.log.sync();
        await this.stillMine(); // before it is called saved
      } catch (e) {
        if (this.closed) throw e; // the log is another process's now, and not ours to shorten (SR7)
        // Half a line may be there. It must not stay in front of the next one.
        await this.log.truncate(this.length).catch(() => { this.closed = true; });
        throw e;
      }
      if (this.length === 0) await flushFolder(this.folder);
      this.length += bytes.length;
      const old: string[] = [];
      for (const [key, stamp, where] of line) {
        const before = this.items.get(key);
        if (before && "file" in before.where) old.push(before.where.file);
        where ? this.items.set(key, { stamp, where }) : this.items.delete(key);
      }
      for (const f of old) await unlink(join(this.folder, "data", f)).catch(() => {});
    } catch (e) {
      for (const f of files) await unlink(join(this.folder, "data", f)).catch(() => {});
      throw failed(e);
    }
    if (this.length > COMPACT_FROM) await this.compact().catch(() => {});
    return true;
  }

  /** Rejects, now and for ever, once another process has taken the folder over. */
  private async stillMine(): Promise<void> {
    if (await this.lock.isMine()) return;
    if (!this.closed) { this.closed = this.lost = true; await this.log.close().catch(() => {}); }
    throw new S5IndexdLocalStorageError("unavailable", "another process has taken over the folder");
  }

  /** Write the log anew if most of it is history. */
  private async compact(): Promise<void> {
    const now = encode([...this.items].map(([key, { stamp, where }]) => [key, stamp, where]));
    if (now.length * 4 > this.length) return;
    const path = join(this.folder, "log");
    await unlink(`${path}.new`).catch(() => {});
    const f = await open(`${path}.new`, "wx", 0o600);
    try { await f.writeFile(now); await f.sync(); } finally { await f.close(); }
    const next = await open(`${path}.new`, "a");
    try { await rename(`${path}.new`, path); } catch (e) { await next.close(); throw e; }
    await flushFolder(this.folder);
    await this.log.close();
    this.log = next;
    this.length = now.length;
  }

  async close(): Promise<void> {
    await this.tail;
    if (this.lost) { this.lost = false; await this.lock.release(); }
    if (this.closed) return;
    this.closed = true;
    await this.log.close();
    await this.lock.release();
  }
  async destroy(): Promise<void> {
    await this.tail;
    if (!this.lost) await this.stillMine();
    if (this.lost) { await this.close(); throw new S5IndexdLocalStorageError("unavailable", "another process has taken over the folder"); }
    if (!this.closed) { this.closed = true; await this.log.close(); }
    await rm(this.folder, { recursive: true, force: true });
    this.items.clear();
    await this.lock.release();
  }
}

/** When a process started, where the system says so: a process number alone can be taken again. */
async function startOf(pid: number): Promise<string> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
}
async function isRunning(pid: number, started: string): Promise<boolean> {
  try { process.kill(pid, 0); } catch (e: any) { if (e?.code !== "EPERM") return false; }
  const now = await startOf(pid);
  return !started || !now || now === started;
}

/**
 * Where process numbers mean something: this start of this computer, and this container. Two containers
 * can share a folder without seeing each other's processes, and both have a process 1 (CR9).
 */
async function placeOf(): Promise<string> {
  const boot = await readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(() => "");
  const space = await readlink("/proc/self/ns/pid").catch(() => "");
  return [hostname(), boot.trim(), space].join(" ");
}

interface Lock { pid: number; started: string; place: string; id: string }
/** The holder touches its lock this often ... */
const BEAT_MS = 3000;
/** ... and one from another place that is not touched for this long is a leftover. */
const DEAD_AFTER_MS = 15_000;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Is somebody using the folder? Answers the content of the lock if not: that is the one that may be removed. */
async function leftover(lock: string): Promise<string | undefined> {
  const read = () => readFile(lock, "utf8").catch(() => undefined);
  let content = await read();
  // Nothing in it: written by a file system without links, and this very moment (see `take`).
  for (let i = 0; i < 10 && content === ""; i++) { await wait(100); content = await read(); }
  if (content === undefined) return undefined; // gone meanwhile
  let there: Lock | undefined;
  try { there = JSON.parse(content); } catch { /* from before a crash of the computer, or from an unreleased version */ }
  // Our own number with no start time (not Linux): a worker thread of ours, or an earlier process. Its sign of life tells.
  const unclear = there?.pid === process.pid && !there.started;
  if (there && typeof there === "object" && there.place === (await placeOf()) && !unclear) {
    // Also our own process, if a worker thread or a second copy of this library holds it.
    if (await isRunning(there.pid, there.started)) throw new S5IndexdEnvironmentError("local-storage-in-use");
    return content;
  }
  // From somewhere else, so only its sign of life counts. Whose clock is right does not matter: does it move?
  const touched = async () => (await stat(lock).catch(() => undefined))?.mtimeMs;
  const before = await touched();
  for (let waited = 0; waited < DEAD_AFTER_MS; waited += 500) {
    await wait(500);
    const now = await touched();
    if (now === undefined) return undefined;
    if (now !== before) throw new S5IndexdEnvironmentError("local-storage-in-use");
  }
  return content;
}

/** The lock of one folder, shared by all its stores in this process. */
interface Held {
  users: number;
  /** Rejects if another process has the folder. */
  taken: Promise<void>;
  /** `false` once another one has taken it over: this process stood still for too long, perhaps in a frozen container (CK5). */
  isMine(): Promise<boolean>;
  release(): Promise<void>;
}
const held = new Map<string, Held>();

/** One process per folder (T5.26). */
async function take(folder: string): Promise<Held> {
  let h = held.get(folder);
  if (h) h.users++; else held.set(folder, (h = lockOf(folder)));
  try { await h.taken; } catch (e) { if (held.get(folder) === h) held.delete(folder); throw e; }
  return h;
}
function lockOf(folder: string): Held {
  const lock = join(folder, "lock");
  let content = "";
  let beat: ReturnType<typeof setInterval> | undefined;
  /** Rejects if that cannot be told right now, for example with too many files open. */
  const isMine = async () => (await readFile(lock, "utf8").catch((e) => { if (e?.code === "ENOENT") return undefined; throw e; })) === content;
  const take = async () => {
    const id = randomBytes(9).toString("hex");
    const draft = join(folder, `lock.${id}`);
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 }); // one that is there already keeps the rights the app gave it
      content = JSON.stringify({ pid: process.pid, started: await startOf(process.pid), place: await placeOf(), id } satisfies Lock);
      await writeFile(draft, content, { mode: 0o600 });
      // The lock appears with its content, in one step; a file that is created and then written is empty
      // for a moment (CR8). Some file systems have no links.
      const put = async (at: string): Promise<boolean> => {
        try { await link(draft, at); return true; } catch (e: any) {
          if (e?.code === "EEXIST") return false;
          try { await writeFile(at, content, { flag: "wx", mode: 0o600 }); return true; } catch (f: any) { if (f?.code === "EEXIST") return false; throw f; }
        }
      };
      /** Whoever holds this may remove a leftover. Nobody else ever removes a lock that is not its own. */
      const turn = join(folder, "lock.turn");
      let seen: { content: string; since: number } | undefined;
      for (;;) {
        if (await put(lock)) break;
        const old = await leftover(lock);
        if (old === undefined) continue;
        if (await put(turn)) {
          try { if ((await readFile(lock, "utf8").catch(() => undefined)) === old) await unlink(lock); } finally { await unlink(turn).catch(() => {}); }
          continue;
        }
        // Another process is at it. That takes a moment, unless it died just then.
        const theirs = await readFile(turn, "utf8").catch(() => "");
        if (!seen || seen.content !== theirs) seen = { content: theirs, since: performance.now() };
        else if (performance.now() - seen.since > 5000) {
          // Moved aside first, so that only one of several can remove it, and looked at: is it still the old one?
          const aside = join(folder, `lock.old.${id}`);
          await rename(turn, aside).catch(() => {});
          const moved = await readFile(aside, "utf8").catch(() => undefined);
          if (moved !== undefined && moved !== theirs) await link(aside, turn).catch(() => {});
          await unlink(aside).catch(() => {});
        }
        await wait(50);
      }
      beat = setInterval(() => void isMine().then((yes) => { const now = new Date(); if (yes) return utimes(lock, now, now); }).catch(() => {}), BEAT_MS);
      beat.unref?.();
    } catch (e: any) {
      throw e instanceof S5IndexdEnvironmentError ? e : new S5IndexdEnvironmentError("no-local-storage", String(e?.message ?? e));
    } finally {
      await unlink(draft).catch(() => {});
    }
  };
  return {
    users: 1,
    taken: take(),
    isMine,
    async release() {
      if (--this.users > 0) return;
      held.delete(folder);
      clearInterval(beat);
      if (await isMine().catch(() => false)) await unlink(lock).catch(() => {});
    },
  };
}

/**
 * Stores that are open in this process. Whoever opens the same one again gets the SAME one: two would
 * each know only their own writes, and overwrite each other's.
 */
const shared = new Map<string, { store: Promise<FolderStore>; users: number }>();

export async function openFolder(path: string, name: string): Promise<LocalStore> {
  await loadNode();
  const folder = resolve(path);
  const at = join(folder, name);
  let entry = shared.get(at);
  if (!entry) {
    entry = {
      users: 0,
      store: (async () => {
        const lock = await take(folder);
        try { return await FolderStore.open(at, lock); } catch (e) { await lock.release(); throw e; }
      })(),
    };
    shared.set(at, entry);
  }
  const mineNow = entry;
  mineNow.users++;
  const forget = () => { if (shared.get(at) === mineNow) shared.delete(at); };
  let store: FolderStore;
  try { store = await mineNow.store; } catch (e) { forget(); throw e; }
  let open = true;
  return {
    get: (key) => store.get(key),
    keys: (prefix) => store.keys(prefix),
    commit: (expected, writes) => store.commit(expected, writes),
    async close() {
      if (!open) return;
      open = false;
      if (--mineNow.users > 0) return;
      forget();
      await store.close();
    },
    async destroy() { open = false; forget(); await store.destroy(); },
  };
}
