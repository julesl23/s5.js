/**
 * Blobs: on this device first, then in the account (D4.4, D5.2).
 *
 *   data <hash>  the content
 *   file <hash>  who needs it here, and why it must not be removed
 *
 * An OWNER is a place that needs the content: `<folder>|f:<name>` for a file listed there, `<folder>#`
 * for a part of a folder's listing. Its value is 1 while the file waits for upload, 0 when it is
 * kept for another reason. A NOTE stands for one save that is writing the content and has not
 * finished. With neither, a content is a mere copy of what is in the account, or superfluous.
 */
import { blake3 } from "@noble/hashes/blake3";
import type { CryptoImplementation } from "../api/crypto.js";
import { DirV1Serialiser, MAGIC_SMALL_FOLDER } from "../fs/dirv1/serialisation.js";
import { S5AbortError, S5BlobNotFoundError, S5BlobUnavailableError } from "../identity/errors.js";
import { awaitWithSignal } from "../util/abort.js";
import type { Env } from "./env.js";
import { sleep } from "./env.js";
import { isPortError } from "./errors.js";
import { forget, type BlobItem } from "./index-store.js";
import type { LocalState, Tx } from "./local-store.js";
import { hex } from "./records.js";
import type { Sync } from "./sync.js";

export interface FileItem {
  /** Length. */
  s: number;
  /** Owners. */
  r: Record<string, 0 | 1>;
  /** Notes: the tab, and when. */
  n: Array<[tab: string, at: number]>;
  /** Last used. */
  u: number;
  /** It is (or was) in the account too, so this copy may be removed to make room. */
  net?: 1;
}
export interface Totals {
  waiting: { bytes: number; files: number };
  /** Copies that may be removed. */
  copies: number;
}

const HOUR = 3600_000;
const WORTH_REMOVING = 64 * 1024;
const EMPTY_FILE = new Uint8Array(0);
const EMPTY_FOLDER = DirV1Serialiser.serialise({ magic: MAGIC_SMALL_FOLDER, header: {}, dirs: new Map(), files: new Map() });
/** Known without being stored anywhere (R2-17, R6-18). */
const CONSTANTS = new Map([EMPTY_FILE, EMPTY_FOLDER].map((b) => [hex(blake3(b)), b]));
/** What `createFile` writes for content that exists nowhere (R6-24). */
const PLACEHOLDER = "00".repeat(32);
/** Needs no upload and is never waited for. */
export const isConstant = (hash: string): boolean => CONSTANTS.has(hash) || hash === PLACEHOLDER;

const isWaiting = (i: FileItem) => Object.values(i.r).includes(1);
const isCopy = (i: FileItem) => i.net === 1 && i.n.length === 0 && Object.keys(i.r).length === 0;
export const noTotals = (): Totals => ({ waiting: { bytes: 0, files: 0 }, copies: 0 });

/** Change what is known about a content; the totals follow, and what nobody needs is removed at once. */
async function change(tx: Tx, hash: string, work: (i: FileItem) => void): Promise<void> {
  if (isConstant(hash)) return;
  const item = await tx.get<FileItem>("file", hash);
  if (!item) return;
  const before = { waiting: isWaiting(item), copy: isCopy(item) };
  work(item);
  const superfluous = !item.net && item.n.length === 0 && Object.keys(item.r).length === 0;
  if (superfluous) { tx.delete("file", hash); tx.delete("data", hash); } else tx.put("file", hash, item);
  const now = { waiting: !superfluous && isWaiting(item), copy: !superfluous && isCopy(item) };
  if (now.waiting === before.waiting && now.copy === before.copy) return;
  const t = (await tx.get<Totals>("meta", "totals")) ?? noTotals();
  const w = Number(now.waiting) - Number(before.waiting);
  tx.put("meta", "totals", {
    waiting: { bytes: t.waiting.bytes + w * item.s, files: t.waiting.files + w },
    copies: t.copies + (Number(now.copy) - Number(before.copy)) * item.s,
  } satisfies Totals);
}

export class Blobs {
  /** The account was emptied or refuses us: this device may hold the last copies, so nothing is removed (D5.9). */
  frozen = false;
  private readonly secondLooks = new Map<string, Promise<void>>();
  private readonly reading = new Map<string, Promise<Uint8Array>>();

  constructor(
    readonly state: LocalState,
    readonly sync: Sync,
    readonly crypto: CryptoImplementation,
    readonly env: Env,
    /** This tab's name in notes. */
    readonly tab: string,
    readonly cacheMax: number
  ) {}

  // --- on this device -------------------------------------------------------------------------

  /** Keep a content for a save that is under way. Resolves when it is on the disk. Answers its hash. */
  async keep(bytes: Uint8Array, by = this.tab): Promise<string> {
    const hash = hex(await this.crypto.hashBlake3(bytes));
    if (isConstant(hash)) return hash;
    this.noted.add(hash);
    await this.state.transact(async (tx) => {
      const now = this.env.now();
      if (!(await tx.get("file", hash))) {
        tx.put("file", hash, { s: bytes.length, r: {}, n: [[by, now]], u: now } satisfies FileItem);
        tx.putBytes("data", hash, bytes);
      } else await change(tx, hash, (i) => { i.n.push([by, now]); i.u = now; });
    });
    return hash;
  }
  /** Contents this tab has written for saves. */
  private readonly noted = new Set<string>();
  /**
   * No call that saves is running in this tab any more, so none of its notes means anything: what a save has
   * listed has an owner, and the rest was refused, or was there already with the same content (CR12).
   */
  async forgetUnfinished(): Promise<void> {
    const mine = [...this.noted];
    this.noted.clear();
    for (let i = 0; i < mine.length; i += 100) {
      await this.state.transact(async (tx) => {
        // Saved again meanwhile: that note belongs to a save that is running.
        for (const h of mine.slice(i, i + 100)) if (!this.noted.has(h) && (await tx.get<FileItem>("file", h))?.n.some(([t]) => t === this.tab)) await change(tx, h, (f) => { f.n = f.n.filter(([t]) => t !== this.tab); });
      });
    }
  }
  /** Is it on this device? */
  static async has(tx: Tx, hash: string): Promise<boolean> { return isConstant(hash) || (await tx.get("file", hash)) !== undefined; }
  static hold(tx: Tx, hash: string, owner: string, waiting: boolean): Promise<void> { return change(tx, hash, (i) => { i.r[owner] = waiting ? 1 : 0; }); }
  static release(tx: Tx, hash: string, owner: string): Promise<void> { return change(tx, hash, (i) => { delete i.r[owner]; }); }
  /** One save of this tab that wrote it is over. */
  static settleNote(tx: Tx, hash: string, tab: string): Promise<void> {
    return change(tx, hash, (i) => { const at = i.n.findIndex(([t]) => t === tab); if (at >= 0) i.n.splice(at, 1); });
  }
  /** It is in the account now. */
  static markStored(tx: Tx, hash: string): Promise<void> { return change(tx, hash, (i) => { i.net = 1; }); }

  /** The content if it is on this device. */
  async local(hash: string): Promise<Uint8Array | undefined> {
    const constant = CONSTANTS.get(hash);
    if (constant) return constant.slice();
    const bytes = await this.state.bytes("data", hash);
    if (bytes) void this.used(hash).catch(() => {});
    return bytes;
  }
  private async used(hash: string): Promise<void> {
    const item = await this.state.get<FileItem>("file", hash);
    // Not at every read: it is a write to the disk each time.
    if (item && this.env.now() - item.u > HOUR / 6) await this.state.transact((tx) => change(tx, hash, (i) => { i.u = this.env.now(); }));
  }

  /** Remove what saves have left that never finished, and the oldest copies if there are too many. */
  async tidy(): Promise<void> {
    const now = this.env.now();
    const old = ([, at]: [string, number]) => now - at >= HOUR || at - now > HOUR;
    for (const [hash, item] of await this.state.all<FileItem>("file")) {
      if (item.n.some(old)) await this.state.transact((tx) => change(tx, hash, (i) => { i.n = i.n.filter((n) => !old(n)); }));
    }
    await this.makeRoom();
  }
  /** Remove the oldest copies until no more than `max` bytes of them are left. */
  async makeRoom(max = this.cacheMax): Promise<void> {
    const over = async () => ((await this.state.get<Totals>("meta", "totals"))?.copies ?? 0) > max;
    if (this.frozen || !(await over())) return;
    const copies = (await this.state.all<FileItem>("file")).filter(([, i]) => isCopy(i)).sort((a, b) => a[1].u - b[1].u);
    for (const [hash] of copies) {
      if (this.frozen || !(await over())) return;
      await this.state.transact((tx) => change(tx, hash, (i) => { if (isCopy(i)) delete i.net; }));
    }
  }

  /**
   * This device is full: remove at least `bytes` of copies, the oldest first. Only what the listing of the
   * account still shows, and nothing small: that would give little, and folder listings are small, without
   * which nothing can be opened offline. The caller has made sure that the account is there. Answers how much went.
   */
  async giveRoom(bytes: number): Promise<number> {
    const copies = (await this.state.all<FileItem>("file")).filter(([, i]) => isCopy(i) && i.s >= WORTH_REMOVING).sort((a, b) => a[1].u - b[1].u);
    let gone = 0;
    for (const [hash, { s }] of copies) {
      if (gone >= bytes || this.frozen) break;
      await this.state.transact(async (tx) => {
        if (!(await tx.get<BlobItem>("blob", hash))?.length) return;
        await change(tx, hash, (i) => { if (isCopy(i)) { delete i.net; tx.after(() => { gone += s; }); } });
      });
    }
    return gone;
  }

  // --- from the account -----------------------------------------------------------------------

  /**
   * The content, checked against its hash. `bypassLocal`: ask the account, unless the content has
   * never been there. Rejects with `S5BlobUnavailableError`, or with `S5BlobNotFoundError` when it is
   * certain that no object holds it.
   */
  async read(hash: string, opts: { signal?: AbortSignal; bypassLocal?: boolean } = {}): Promise<Uint8Array> {
    if (opts.signal?.aborted) throw new S5AbortError("read", opts.signal.reason);
    const item = opts.bypassLocal && !isConstant(hash) ? await this.state.get<FileItem>("file", hash) : undefined;
    if (!item?.net) {
      const here = await this.local(hash);
      if (here) return here;
    }
    // Readers of one content share the work; each may stop waiting for itself.
    let work = this.reading.get(hash);
    if (!work) {
      work = this.fetch(hash).finally(() => this.reading.delete(hash));
      work.catch(() => {});
      this.reading.set(hash, work);
    }
    return (await awaitWithSignal(work, opts.signal, "read")).slice();
  }

  private async fetch(hash: string): Promise<Uint8Array> {
    const unavailable = (why: string) => new S5BlobUnavailableError(`This content cannot be read from the user's Sia storage right now (${why}). Try again later.`, { cid: hash, cached: false, attempts: [] });
    for (let look = 0; ; look++) {
      const objects = [...((await this.state.get<BlobItem>("blob", hash)) ?? [])].sort((a, b) => b[1] - a[1]);
      let failed: string | undefined;
      for (const [id] of objects) {
        try {
          const bytes = await this.sync.port.read(id);
          if (hex(await this.crypto.hashBlake3(bytes)) !== hash) { failed = "it arrived damaged"; continue; }
          await this.remember(hash, bytes);
          return bytes;
        } catch (e) {
          if (isPortError(e, "gone")) await this.state.transact((tx) => forget(tx, id));
          else if (isPortError(e)) failed = e.kind;
          else throw e;
        }
      }
      if (failed) throw unavailable(failed);
      // No object is left. Before that is believed: look again, and once more after a while (D4.3 c).
      if (look === 0 && objects.length === 0 && !(await this.sync.complete())) {
        this.sync.settleInBackground();
        throw unavailable("the list of what is stored is not complete yet");
      }
      try {
        if (look === 0) await this.sync.sync();
        else if (look === 1) await this.lookAgainLater(hash);
        else break;
      } catch (e) {
        if (isPortError(e)) throw unavailable(e.kind);
        throw e;
      }
    }
    throw new S5BlobNotFoundError("This content is not in the user's Sia storage any more. Trying again will not help. If you still have it, save it under another name: that brings this file back too.", { cid: hash, cached: false, attempts: [] });
  }
  private lookAgainLater(hash: string): Promise<void> {
    let look = this.secondLooks.get(hash);
    if (!look) {
      look = sleep(this.env, this.sync.settleMs).then(() => this.sync.sync()).finally(() => this.secondLooks.delete(hash));
      this.secondLooks.set(hash, look);
    }
    return look;
  }

  /** Keep a copy of what was read. A full device is no reason for a read to fail. */
  private async remember(hash: string, bytes: Uint8Array): Promise<void> {
    if (bytes.length > this.cacheMax / 2) return;
    try {
      await this.state.transact(async (tx) => {
        if (await tx.get("file", hash)) return change(tx, hash, (i) => { i.net = 1; i.u = this.env.now(); });
        tx.putBytes("data", hash, bytes);
        tx.put("file", hash, { s: bytes.length, r: {}, n: [["", 0]], u: this.env.now(), net: 1 } satisfies FileItem);
        await change(tx, hash, (i) => { i.n = []; }); // counts it
      });
      await this.makeRoom();
    } catch { /* read all the same */ }
  }
}
