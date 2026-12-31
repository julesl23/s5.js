/**
 * What this device shows of each folder, and how changes get into it (D5.4, D5.5, D5.8).
 *
 *   folder <public key>   kept as long as a folder has changes that are waiting or not confirmed
 *
 * `seen` are stored versions this device's version is known to contain, oldest first. The last one is
 * the BASE of the waiting changes; the earlier ones are kept until the uploads after them are
 * confirmed, because if one of those turns out to have lost a clash, everything since the version
 * before it has to be put onto the winner. There is always one set of changes: from the newest version
 * the head descends from, to `dev`.
 *
 * As long as this item exists the folder is shown as `dev`, never as the stored head. So another
 * device's version is never shown, and nothing is built on it, without this device's own changes (R6-5).
 */
import type { CryptoImplementation } from "../api/crypto.js";
import type { DirRef, DirV1, FileRef } from "../fs/dirv1/types.js";
import { createRegistryEntry, type RegistryEntry } from "../registry/entry.js";
import { Blobs, isConstant, noTotals, type FileItem, type Totals } from "./blobs.js";
import type { Env } from "./env.js";
import { isS5BlobNotFoundError } from "../identity/errors.js";
import { S5IndexdLocalStorageError, S5IndexdWaitingLimitError } from "./errors.js";
import { type BlobItem, headOf, type KeyItem } from "./index-store.js";
import { change, compare, decodeListing, encodeListing, entryOf, isEmpty, MissingPart, sameEntry, type Change, type EntryKey, type Parts, type Ref } from "./listing.js";
import type { LocalState, Tx } from "./local-store.js";
import { parseConflictCopyName, putBeside, redo, type RedoResult } from "./redo.js";
import { relation, revisionConflict } from "./registry.js";
import { blobOf, hex, signedEntry, unhex, type SignedEntry } from "./records.js";

export interface Seen {
  /** The entry, hex; `null`: there was none. */
  e: string | null;
  /** This device uploaded it, then. */
  own?: number;
  /** Nobody has checked yet that there is none (D5.10). */
  un?: 1;
  /** Its listing is gone for good, and the app has said that this device's version goes on top (`repairDirectory`). */
  gone?: 1;
}
export interface FolderState {
  path: string;
  seen: Seen[];
  /** What the device shows: an entry, hex. */
  dev: string;
  /** For each name changed since the last seen version: the number of the save that changed it last. */
  ch: Record<EntryKey, number>;
  /** When the oldest waiting change was made. */
  since?: number;
  /** Contents of waiting files, and of files uploaded but not confirmed: name to hash. */
  f: Record<EntryKey, string>;
  up: Record<EntryKey, string>;
  /** Parts of listings kept here: made by this device since the last seen version, and others needed for comparing. */
  own: string[];
  kept: string[];
  /** Of the waiting files, those whose name is new: how large they are (D5.7). */
  fresh: Record<EntryKey, number>;
  /** Created here and not listed by its parent yet (R6-27). */
  loose?: 1;
  /** Records that were about to be pinned: object ID and entry. */
  pins?: Array<{ o: string; e: string }>;
}
export const isWaiting = (s: FolderState): boolean => s.seen[s.seen.length - 1].e !== s.dev;

export interface KeySet { publicKey: Uint8Array; writeKey?: Uint8Array; encryptionKey?: Uint8Array }
/** Names on which a conflict has left another device's text that this device's app may not know, and since when (R6-2). Kind "marks". */
type Marks = Record<EntryKey, number>;
/** A record that was about to be pinned. Kind "pin", by object ID. `gone`: the feed has shown its delete line. */
export interface PinItem { pk: string; gone?: 1 }
/** Keys of a folder by its path, from the seed alone. */
export type KeysOf = (path: string) => Promise<KeySet>;

export type StoredConflict = { id: string; path: string; copyPath?: string };
export interface FolderNews {
  conflicts: StoredConflict[];
  superseded: Array<{ path: string; publicKey: string; mine: string; head: string }>;
  /** Folders that look different now. */
  changed: boolean;
}

/** What one tab knows in memory. Another tab has its own. */
export class Tab {
  /** Paths of folders FS5 has resolved: public key to path (D5.4, "folder notes"). */
  readonly paths = new Map<string, string>();
  /** Entries given to FS5, by folder and revision. */
  private readonly handed = new Map<string, Map<number, Set<string>>>();
  /** Folders FS5 is creating at this moment, and those of them whose absence is not proven (D5.10). */
  readonly creating = new Map<string, number>();
  readonly unproven = new Set<string>();
  /** Folders whose unreadable version is being replaced on the app's word (`repairDirectory`). */
  readonly repairing = new Set<string>();
  /** When the contents of a file were last read in this tab. */
  readonly fetched = new Map<string, number>();
  /** Folders opened here, and the version shown last. */
  readonly opened = new Map<string, string | undefined>();
  constructor(readonly id: string) {}

  hand(pk: string, revision: number, entry: string): void {
    const byRevision = this.handed.get(pk) ?? new Map<number, Set<string>>();
    this.handed.set(pk, byRevision);
    byRevision.set(revision, (byRevision.get(revision) ?? new Set()).add(entry));
    for (const r of byRevision.keys()) if (byRevision.size > 8) byRevision.delete(r); else break;
    this.opened.set(pk, entry);
  }
  /** The entry a new one of `revision` was built on; `undefined` if that is not clear. */
  builtOn(pk: string, revision: number): string | undefined {
    const e = this.handed.get(pk)?.get(revision - 1);
    return e?.size === 1 ? [...e][0] : undefined;
  }
  forget(pk: string): void { this.handed.delete(pk); }
}

/** Notes on parts fetched for a transaction, which have nothing to do with a save. */
const PULLED = "parts";
export const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
export const depthOf = (path: string): number => (path === "" ? 0 : path.split("/").length);
export const joined = (path: string, name: string) => (path ? `${path}/${name}` : name);
export const childKey = (ref: Ref): string | undefined => {
  const link = (ref as DirRef).link;
  return link?.type === "mutable_registry_ed25519" && link.publicKey ? `ed${hex(link.publicKey)}` : undefined;
};

export class Folders {
  /** Set while uploading has stopped, for the message of a refused save. */
  blocked?: string;

  constructor(
    readonly state: LocalState,
    readonly blobs: Blobs,
    readonly crypto: CryptoImplementation,
    readonly env: Env,
    readonly tab: Tab,
    readonly keys: KeysOf,
    readonly maxWaitingBytes: number
  ) {}

  // --- reading --------------------------------------------------------------------------------

  /** The version of a folder this device shows: its own if it has changes, otherwise the stored head. */
  async view(tx: Pick<Tx, "get">, pk: string): Promise<{ st?: FolderState; key?: KeyItem; entry?: SignedEntry }> {
    const st = await tx.get<FolderState>("folder", pk);
    const key = await tx.get<KeyItem>("key", pk);
    return { st, key, entry: st ? signedEntry(unhex(st.dev), this.crypto) : headOf(key, this.crypto)?.signed };
  }
  parts(tx: Tx): Parts {
    return async (hash) => {
      const b = isConstant(hash) ? await this.blobs.local(hash) : await tx.bytes("data", hash);
      if (!b) throw new MissingPart(hash);
      return b;
    };
  }
  async listing(tx: Tx, entry: SignedEntry | string | null | undefined, path: string): Promise<DirV1 | undefined> {
    if (!entry) return undefined;
    const signed = typeof entry === "string" ? signedEntry(unhex(entry), this.crypto) : entry;
    return decodeListing(await this.parts(tx)(blobOf(signed.entry)), path === "" ? (await this.keys("")).encryptionKey : undefined, this.crypto);
  }

  /**
   * A transaction over folders. Parts that are not on the device are fetched, outside the transaction,
   * and it starts again. If one cannot be had, the failure says which and why (`S5Blob…Error`).
   */
  async withParts<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const pulled: string[] = [];
    try {
      for (;;) {
        try { return await this.state.transact(work); } catch (e) {
          if (!(e instanceof MissingPart)) throw e;
          if (pulled.includes(e.hash)) throw new S5IndexdLocalStorageError("damaged", `part ${e.hash}`);
          const bytes = await this.blobs.read(e.hash);
          await this.blobs.keep(bytes, PULLED);
          await this.state.transact((tx) => Blobs.markStored(tx, e.hash));
          pulled.push(e.hash);
        }
      }
    } finally {
      if (pulled.length) await this.state.transact(async (tx) => { for (const h of pulled) await Blobs.settleNote(tx, h, PULLED); }).catch(() => {});
    }
  }

  // --- saving ---------------------------------------------------------------------------------

  /** `registrySet` of FS5: one local transaction, or nothing (D5.4). */
  async save(entry: RegistryEntry): Promise<void> {
    const signed = signedEntry(entry, this.crypto);
    const pk = hex(entry.pk);
    const path = this.tab.paths.get(pk);
    if (path === undefined) throw new Error("Internal error: a folder is being saved whose path is not known");
    let written: string[] = [];
    try {
      const news = await this.withParts(async (tx) => {
        written = [];
        return this.saveIn(tx, pk, path, signed, written);
      });
      this.tab.unproven.delete(pk);
      this.tab.forget(pk);
      this.tab.opened.set(pk, news.dev);
      this.onSaved?.(news.conflicts);
    } catch (e) {
      this.tab.forget(pk);
      if (e instanceof S5IndexdWaitingLimitError) {
        // Nothing was saved, and nothing of it stays on the device.
        await this.state.transact(async (tx) => { for (const h of written) await Blobs.settleNote(tx, h, this.tab.id); }).catch(() => {});
      }
      throw e;
    }
  }
  /** Called after every save, with the conflicts it has created. */
  onSaved?: (conflicts: StoredConflict[]) => void;

  // --- the neighbouring folders (D5.5, "two checks") ------------------------------------------

  /**
   * What the base check cannot see, because a folder and its parent are different keys: a removed
   * subfolder into which another device has put something, and a folder with changes that another
   * device has removed. `true`: something of this kind was there. With `fix` it is put right.
   */
  async neighbours(fix: boolean, skip: ReadonlySet<string> = new Set()): Promise<boolean> {
    let any = false;
    for (let round = 0; round < 64; round++) {
      const all = (await this.state.all<FolderState>("folder")).filter(([pk, st]) => !st.loose && !skip.has(pk));
      all.sort((a, b) => depthOf(b[1].path) - depthOf(a[1].path));
      let found = false;
      for (const [pk] of all) {
        const wrong = await this.withParts((tx) => this.wrongWith(tx, pk));
        if (!wrong) continue;
        if (!fix) return true;
        found = any = true;
        if (wrong.back.length) await this.relist(wrong.path, wrong.back.map((b) => [b.key, b.ref]), wrong.back.map((b) => joined(wrong.path, b.key.slice(2))));
        if (wrong.unlisted !== undefined) {
          const publicKey = (await this.keys(wrong.unlisted)).publicKey;
          const ref: DirRef = { link: { type: "mutable_registry_ed25519", publicKey: publicKey.subarray(1) }, ts_seconds: Math.floor(this.env.now() / 1000) };
          await this.relist(parentOf(wrong.unlisted), [[`d:${nameOf(wrong.unlisted)}`, ref]], []);
        }
      }
      if (!found) return any;
    }
    return any;
  }
  private async wrongWith(tx: Tx, pk: string): Promise<{ path: string; back: Array<{ key: EntryKey; ref: Ref }>; unlisted?: string } | undefined> {
    const st = await tx.get<FolderState>("folder", pk);
    if (!st) return undefined;
    const back: Array<{ key: EntryKey; ref: Ref }> = [];
    const dev = await this.listing(tx, st.dev, st.path);
    const { changes } = st.seen[0].e === st.dev ? { changes: [] } : await compare(await this.seenListing(tx, st.seen[0], st.path), dev, this.parts(tx));
    for (const c of changes) {
      if (c.key.startsWith("d:") && !c.after && c.before && !(await this.isEmptyHere(tx, childKey(c.before), joined(st.path, c.key.slice(2))))) back.push({ key: c.key, ref: c.before });
    }
    // An empty folder that another device has removed may stay removed.
    const unlisted = dev && !(await isEmpty(dev, this.parts(tx))) ? await this.unlistedAt(tx, st.path, st) : undefined;
    return back.length || unlisted !== undefined ? { path: st.path, back, ...(unlisted !== undefined ? { unlisted } : {}) } : undefined;
  }

  private async saveIn(tx: Tx, pk: string, path: string, signed: SignedEntry, written: string[]): Promise<{ dev: string; conflicts: StoredConflict[] }> {
    const { st, entry: shown } = await this.view(tx, pk);
    const creating = this.tab.creating.has(pk);
    const unproven = this.tab.unproven.has(pk) && signed.entry.revision === 1;
    // 1. Built on exactly what the device shows now?
    const builtOn = signed.entry.revision === 1 ? undefined : this.tab.builtOn(pk, signed.entry.revision);
    if (unproven ? st : (shown && hex(shown.bytes)) !== builtOn || (signed.entry.revision > 1 && !builtOn)) throw revisionConflict();

    const parts = this.parts(tx);
    const repairing = this.tab.repairing.has(pk) && !st;
    const before = unproven || repairing ? undefined : await this.listing(tx, shown, path);
    let now = (await this.listing(tx, signed, path))!;
    const difference = await compare(before, now, parts);
    // What this call has written, wherever it ends.
    written.push(blobOf(signed.entry), ...difference.added, ...difference.changes.flatMap((c) => (c.after && !("link" in c.after) ? [hex(c.after.hash)] : [])));

    // 2. The neighbouring folders must fit (R6-3).
    for (const c of difference.changes) {
      if (!c.key.startsWith("d:") || c.after || !c.before) continue;
      if (!(await this.isEmptyHere(tx, childKey(c.before), joined(path, c.key.slice(2))))) throw revisionConflict();
    }
    if (!creating && !(await this.isListed(tx, path, st))) throw revisionConflict();

    // 3. Everything it lists anew must be here.
    for (const h of written) if (!(await Blobs.has(tx, h))) throw new S5IndexdLocalStorageError("damaged", `content ${h}`);

    // The first save after a conflict keeps the other device's text, if this tab has not read it (R6-2).
    const conflicts: StoredConflict[] = [];
    const marks: Marks = { ...(await tx.get<Marks>("marks", pk)) };
    const marked = Object.keys(marks).length;
    const extra: RedoResult = { set: new Map(), conflicts: [], origin: new Map() };
    for (const c of difference.changes) {
      const mark = marks[c.key];
      if (mark === undefined) continue;
      delete marks[c.key];
      if (!c.after || !c.before || (this.tab.fetched.get(hex((c.before as FileRef).hash)) ?? -1) > mark) continue;
      const copy = await putBeside(extra, c.key, c.before, (k) => entryOf(now, k, parts), { day: (r) => this.savedAt(r, st) });
      conflicts.push({ id: hex(this.env.random(8)), path: joined(path, c.key.slice(2)), copyPath: joined(path, copy) });
    }
    let version = signed;
    if (extra.set.size) {
      const made = await this.build(tx, path, now, extra.set, signed.entry.revision + 1);
      now = made.dir;
      version = made.entry;
      // FS5's own version was only a step on the way.
      for (const h of [blobOf(signed.entry), ...difference.added.filter((p) => !made.parts.has(p))]) await Blobs.settleNote(tx, h, this.tab.id);
    }

    const state: FolderState = st ?? {
      path, seen: [{ e: unproven || !shown ? null : hex(shown.bytes), ...(unproven ? { un: 1 as const } : {}), ...(repairing ? { gone: 1 as const } : {}) }],
      dev: "", ch: {}, f: {}, up: {}, fresh: {}, own: [], kept: [],
    };
    if (creating) state.loose = 1;
    else if (state.loose && (await this.listedByParent(tx, path))) delete state.loose; // see `settleLoose`
    if (Object.keys(marks).length !== marked) Object.keys(marks).length ? tx.put("marks", pk, marks) : tx.delete("marks", pk);
    const number = await this.nextNumber(tx);
    const all = extra.set.size ? await compare(before, now, parts) : difference;
    const wereNew = new Set(all.changes.filter((c) => !c.before || c.key in state.fresh).map((c) => c.key));
    await this.holdFiles(tx, pk, state, all.changes.map((c) => [c.key, c.after]));
    for (const c of all.changes) {
      state.ch[c.key] = number;
      if (wereNew.has(c.key) && state.f[c.key]) {
        const here = await tx.get<FileItem>("file", state.f[c.key]);
        if (here) state.fresh[c.key] = here.s; // otherwise it is kept from the account, and is no news there
      }
    }
    await this.holdParts(tx, pk, state, all, shown && !unproven && !repairing ? blobOf(shown.entry) : undefined, blobOf(version.entry));
    for (const h of new Set(written)) await Blobs.settleNote(tx, h, this.tab.id);
    state.dev = hex(version.bytes);
    state.since ??= this.env.now();
    tx.put("folder", pk, state);
    for (const c of all.changes) if (c.key.startsWith("d:") && c.after) await this.unloose(tx, childKey(c.after));
    if (conflicts.length) await this.noteConflicts(tx, conflicts);
    await this.checkLimit(tx, all);
    return { dev: state.dev, conflicts };
  }

  private async checkLimit(tx: Tx, d: { changes: Change[] }): Promise<void> {
    const now = (await tx.get<Totals>("meta", "totals")) ?? noTotals();
    const before = (await this.state.get<Totals>("meta", "totals")) ?? noTotals();
    if (now.waiting.bytes <= this.maxWaitingBytes || now.waiting.bytes <= before.waiting.bytes) return;
    let needed = 0;
    for (const c of d.changes) if (c.after && !("link" in c.after)) needed += (await tx.get<FileItem>("file", hex(c.after.hash)))?.s ?? 0;
    throw new S5IndexdWaitingLimitError({ waitingBytes: before.waiting.bytes, limitBytes: this.maxWaitingBytes, neededBytes: needed, blocked: this.blocked });
  }

  private async nextNumber(tx: Tx): Promise<number> {
    const n = ((await tx.get<number>("meta", "save")) ?? 0) + 1;
    tx.put("meta", "save", n);
    return n;
  }
  private savedAt(ref: Ref, st?: FolderState): number {
    const t = (ref as FileRef).timestamp;
    return t !== undefined ? t * 1000 : (st?.since ?? this.env.now());
  }
  async noteConflicts(tx: Tx, conflicts: StoredConflict[]): Promise<void> {
    tx.put("meta", "conflicts", [...((await tx.get<StoredConflict[]>("meta", "conflicts")) ?? []), ...conflicts]);
  }
  private async unloose(tx: Tx, pk: string | undefined): Promise<void> {
    const child = pk && (await tx.get<FolderState>("folder", pk));
    if (child && child.loose) { delete child.loose; tx.put("folder", pk, child); }
  }

  /**
   * A folder that is being created waits until its parent lists it (R6-27). Normally the parent's save
   * ends that. But if another device had created the same folder, and its version of the parent arrives
   * between the two steps, FS5 finds the folder listed and never saves the parent. Without this the folder
   * would wait for ever, and everything in it with it. One that nobody lists after an hour and that is empty is a leftover.
   */
  async settleLoose(): Promise<void> {
    for (const [pk, there] of await this.state.all<FolderState>("folder")) {
      if (!there.loose) continue;
      await this.withParts(async (tx) => {
        const st = await tx.get<FolderState>("folder", pk);
        if (!st?.loose) return;
        if (await this.listedByParent(tx, st.path)) { delete st.loose; tx.put("folder", pk, st); return; }
        const dev = await this.listing(tx, st.dev, st.path);
        if (this.env.now() - (st.since ?? 0) > 3600_000 && !this.tab.creating.has(pk) && dev && (await isEmpty(dev, this.parts(tx)))) await this.drop(tx, pk, st);
      });
    }
  }
  private async listedByParent(tx: Tx, path: string): Promise<boolean> {
    if (path === "") return true;
    const parent = parentOf(path);
    const dir = await this.listing(tx, (await this.view(tx, hex((await this.keys(parent)).publicKey))).entry, parent);
    return !!dir && (await entryOf(dir, `d:${nameOf(path)}`, this.parts(tx))) !== undefined;
  }

  /** Is a folder empty as this device shows it? One that nothing is known about counts as empty. */
  async isEmptyHere(tx: Tx, pk: string | undefined, path: string): Promise<boolean> {
    if (!pk) return true;
    const dir = await this.listing(tx, (await this.view(tx, pk)).entry, path);
    return !dir || isEmpty(dir, this.parts(tx));
  }
  /** Is it listed by its parent, up to the root? One that was created a moment ago need not be yet. */
  async isListed(tx: Tx, path: string, st?: FolderState): Promise<boolean> {
    return (await this.unlistedAt(tx, path, st)) === undefined;
  }
  /** The first folder on the way up that its parent does not list. */
  async unlistedAt(tx: Tx, path: string, st?: FolderState): Promise<string | undefined> {
    for (let at = path, state = st; at !== ""; at = parentOf(at), state = undefined) {
      state ??= await tx.get<FolderState>("folder", hex((await this.keys(at)).publicKey));
      if (state?.loose) return undefined;
      const parent = parentOf(at);
      const dir = await this.listing(tx, (await this.view(tx, hex((await this.keys(parent)).publicKey))).entry, parent);
      if (!dir || !(await entryOf(dir, `d:${nameOf(at)}`, this.parts(tx)))) return at;
    }
    return undefined;
  }

  // --- what has to stay on the device ---------------------------------------------------------

  /**
   * These names have these contents now (`undefined`: none). Everything new is held BEFORE anything old is
   * let go: a content may only have moved to another name, and nobody else may have it.
   */
  /**
   * Something may wait here whose content is only in the account: another device's text that is kept as a
   * second copy (R6-2), or an entry that was put back. That device may replace it, and then cleanup removes it.
   */
  lacks = true;
  /** Fetch such contents, so that what waits here does not depend on anybody else. */
  async bringHere(): Promise<void> {
    this.lacks = false;
    try {
      for (const [pk, { f }] of await this.state.all<FolderState>("folder")) for (const [key, hash] of Object.entries(f)) {
        if (await this.state.get("file", hash)) continue;
        let bytes: Uint8Array;
        try { bytes = await this.blobs.read(hash); } catch (e) {
          if (isS5BlobNotFoundError(e)) continue; // `giveUp` decides when it is to be uploaded
          throw e;
        }
        await this.blobs.keep(bytes, PULLED);
        await this.state.transact(async (tx) => {
          if ((await tx.get<FolderState>("folder", pk))?.f[key as EntryKey] === hash) await Blobs.hold(tx, hash, `${pk}|${key}`, true);
          await Blobs.settleNote(tx, hash, PULLED);
        });
      }
    } catch (e) { this.lacks = true; throw e; }
  }
  /**
   * A content that waits here is neither on this device nor in the account, for certain. Whoever saved it
   * has replaced it since, and its time is up. Only the entries with it go back to how they are stored;
   * otherwise nothing of their folders could ever be uploaded again. `false`: it was none of ours.
   */
  async giveUp(hash: string): Promise<boolean> {
    let any = false;
    for (const [pk, { f }] of await this.state.all<FolderState>("folder")) {
      if (!Object.values(f).includes(hash)) continue;
      any = (await this.withParts(async (tx) => {
        const st = await tx.get<FolderState>("folder", pk);
        const keys = st ? (Object.keys(st.f) as EntryKey[]).filter((k) => st.f[k] === hash) : [];
        if (!st || !keys.length || (await Blobs.has(tx, hash)) || (await tx.get<BlobItem>("blob", hash))?.length) return false;
        const parts = this.parts(tx);
        const shown = signedEntry(unhex(st.dev), this.crypto);
        const [from, base] = [await this.listing(tx, st.dev, st.path), await this.seenListing(tx, st.seen[st.seen.length - 1], st.path)];
        const set: Array<[EntryKey, Ref | undefined]> = [];
        for (const k of keys) set.push([k, base && (await entryOf(base, k, parts))]);
        const made = await this.build(tx, st.path, from, set, shown.entry.revision + 1);
        await this.holdFiles(tx, pk, st, set.map(([k]) => [k, undefined]));
        for (const k of keys) delete st.ch[k];
        await this.holdParts(tx, pk, st, await compare(from, made.dir, parts), blobOf(shown.entry), blobOf(made.entry.entry));
        st.dev = hex(made.entry.bytes);
        tx.put("folder", pk, st);
        return true;
      })) || any;
    }
    return any;
  }
  private async holdFiles(tx: Tx, pk: string, st: FolderState, names: Iterable<[EntryKey, Ref | undefined]>): Promise<void> {
    const files = [...names].filter(([key]) => key.startsWith("f:"));
    const release: Array<[hash: string, owner: string]> = [];
    for (const [key, after] of files) {
      const owner = `${pk}|${key}`;
      const old = st.f[key] ?? st.up[key];
      const hash = after && hex((after as FileRef).hash);
      delete st.up[key];
      delete st.f[key];
      delete st.fresh[key];
      if (hash && !isConstant(hash)) {
        await Blobs.hold(tx, hash, owner, true);
        st.f[key] = hash;
        if (!(await Blobs.has(tx, hash))) tx.after(() => { this.lacks = true; });
      }
      if (old && old !== hash) release.push([old, owner]);
    }
    for (const [hash, owner] of release) await Blobs.release(tx, hash, owner);
  }

  /** After the shown version has changed: which parts of listings are needed, and which are not any more. */
  private async holdParts(tx: Tx, pk: string, st: FolderState, d: { gone: string[]; added: string[] }, oldBlob: string | undefined, newBlob: string): Promise<void> {
    const owner = `${pk}#`;
    const own = new Set(st.own);
    const kept = new Set(st.kept);
    for (const p of [...d.added, newBlob]) if (!own.has(p) && !kept.has(p)) { await Blobs.hold(tx, p, owner, false); own.add(p); }
    for (const p of [...d.gone, ...(oldBlob && oldBlob !== newBlob ? [oldBlob] : [])]) {
      if (own.delete(p)) await Blobs.release(tx, p, owner);
      else if (!kept.has(p)) { await Blobs.hold(tx, p, owner, false); kept.add(p); } // of a stored version: needed to compare with
    }
    st.own = [...own];
    st.kept = [...kept];
  }
  /** Keep exactly what comparing `seen` with the shown version needs. */
  private async trimParts(tx: Tx, pk: string, st: FolderState): Promise<void> {
    const parts = this.parts(tx);
    const dev = await this.listing(tx, st.dev, st.path);
    const kept = new Set<string>();
    const own = new Set<string>([blobOf(signedEntry(unhex(st.dev), this.crypto).entry)]);
    for (const [i, s] of st.seen.entries()) {
      if (!s.e || s.gone) continue;
      const d = await compare(await this.listing(tx, s.e, st.path), dev, parts);
      kept.add(blobOf(signedEntry(unhex(s.e), this.crypto).entry));
      for (const p of d.gone) kept.add(p);
      if (i === st.seen.length - 1) for (const p of d.added) own.add(p);
    }
    for (const p of kept) own.delete(p);
    const owner = `${pk}#`;
    const need = new Set([...own, ...kept]);
    for (const p of new Set([...st.own, ...st.kept])) if (!need.has(p)) await Blobs.release(tx, p, owner);
    for (const p of need) if (!st.own.includes(p) && !st.kept.includes(p)) await Blobs.hold(tx, p, owner, false);
    st.own = [...own];
    st.kept = [...kept];
  }
  /** The folder is as it is stored: nothing about it has to stay. */
  private async drop(tx: Tx, pk: string, st: FolderState): Promise<void> {
    for (const p of new Set([...st.own, ...st.kept])) { await Blobs.markStored(tx, p); await Blobs.release(tx, p, `${pk}#`); }
    for (const [key, hash] of [...Object.entries(st.f), ...Object.entries(st.up)]) await Blobs.release(tx, hash, `${pk}|${key}`);
    for (const p of st.pins ?? []) tx.delete("pin", p.o);
    tx.delete("folder", pk);
  }
  /** The listing of a version this device has seen. */
  seenListing(tx: Tx, s: Seen, path: string): Promise<DirV1 | undefined> { return this.listing(tx, s.gone ? null : s.e, path); }

  /** What is waiting is exactly what differs from the last version seen. Everything else that was held as waiting has been stored. */
  private async recount(tx: Tx, pk: string, st: FolderState): Promise<void> {
    const last = st.seen[st.seen.length - 1];
    const { changes } = last.e === st.dev ? { changes: [] } : await compare(await this.seenListing(tx, last, st.path), await this.listing(tx, st.dev, st.path), this.parts(tx));
    const waits = new Set(changes.map((c) => c.key));
    for (const [key, hash] of Object.entries(st.f)) {
      if (waits.has(key)) continue;
      await Blobs.markStored(tx, hash);
      await Blobs.hold(tx, hash, `${pk}|${key}`, false);
      delete st.f[key];
      st.up[key] = hash;
    }
    for (const key of Object.keys(st.fresh)) if (!st.f[key] || changes.find((c) => c.key === key)?.before) delete st.fresh[key];
    const ch: FolderState["ch"] = {};
    for (const c of changes) ch[c.key] = st.ch[c.key] ?? (await this.nextNumber(tx));
    st.ch = ch;
    if (!changes.length) delete st.since; else st.since ??= this.env.now();
  }

  // --- versions made here ---------------------------------------------------------------------

  /** A new version of a folder: `from` with some entries changed, signed with the folder's own key. */
  async build(tx: Tx, path: string, from: DirV1 | undefined, set: Iterable<[EntryKey, Ref | undefined]>, revision: number): Promise<{ dir: DirV1; entry: SignedEntry; parts: Set<string> }> {
    const keep = async (bytes: Uint8Array): Promise<string> => {
      const hash = hex(this.crypto.hashBlake3Sync(bytes));
      if (!isConstant(hash) && !(await tx.get("file", hash))) {
        tx.putBytes("data", hash, bytes);
        tx.put("file", hash, { s: bytes.length, r: {}, n: [], u: this.env.now() } satisfies FileItem);
      }
      return hash;
    };
    const keys = await this.keys(path);
    const { dir, made } = await change(from, set, this.parts(tx), keep, keys.encryptionKey !== undefined);
    const blob = await keep(await encodeListing(dir, keys.encryptionKey, this.crypto));
    const pair = await this.crypto.newKeyPairEd25519(keys.writeKey!);
    const entry = signedEntry(await createRegistryEntry(pair, new Uint8Array([0x1e, ...unhex(blob)]), revision, this.crypto), this.crypto);
    return { dir, entry, parts: new Set([...made, blob]) };
  }

  // --- taking in what other devices have stored -----------------------------------------------

  /**
   * Bring a folder with changes up to the stored head (D5.5, D5.8). If the head was not built on this
   * device's last upload, that upload lost a clash, and its changes are put onto the winner together
   * with everything saved since. All of it is one transaction; until it is done the folder goes on
   * showing this device's version.
   */
  async absorb(pk: string): Promise<FolderNews> {
    return this.withParts(async (tx) => {
      const news: FolderNews = { conflicts: [], superseded: [], changed: false };
      const st = await tx.get<FolderState>("folder", pk);
      if (!st) return news;
      const key = await tx.get<KeyItem>("key", pk);
      const head = headOf(key, this.crypto);
      if (await this.takeInPins(tx, st, key)) await this.recount(tx, pk, st);
      const last = () => st.seen[st.seen.length - 1];
      if (!head || last().e === hex(head.signed.bytes)) { tx.put("folder", pk, st); return news; }

      // The newest version seen here that the head contains.
      const entries = st.seen.map((s) => (s.e ? signedEntry(unhex(s.e), this.crypto) : undefined));
      let at = st.seen.length - 1;
      let lost: "no" | "yes" | "cannot be told" = "no";
      for (; at >= 0; at--) {
        const r = entries[at] ? relation(key, entries[at]!) : "descends";
        if (r === "same" || r === "descends") break;
        if (r === "unknown") {
          // Without an upload of our own at stake this is just another device's later version.
          lost = at === st.seen.length - 1 && st.seen.slice(1).some((s) => s.own !== undefined) ? "cannot be told" : lost;
          break;
        }
        if (st.seen[at].own === undefined && at === 0) break;
        lost = "yes";
      }
      at = Math.max(at, 0);

      const parts = this.parts(tx);
      const mine = await this.listing(tx, st.dev, st.path);
      const theirs = (await this.listing(tx, head.signed, st.path))!;
      const base = await this.seenListing(tx, st.seen[at], st.path);
      const { changes } = await compare(base, mine, parts);
      const { set, conflicts, origin } = await this.redoOnto(tx, st, changes, theirs, news);
      if (lost === "cannot be told") await this.keepWhatWasNotIncluded(tx, st, at, changes, theirs, { set, conflicts, origin });
      if (lost === "yes") {
        for (const s of st.seen.slice(at + 1)) if (s.own !== undefined) news.superseded.push({ path: st.path, publicKey: pk, mine: s.e!, head: hex(head.signed.bytes) });
      }

      const shown = signedEntry(unhex(st.dev), this.crypto);
      const made = set.size ? await this.build(tx, st.path, theirs, set, Math.max(shown.entry.revision, head.signed.entry.revision) + 1) : { dir: theirs, entry: head.signed, parts: new Set<string>() };
      const old = st.ch;
      const number = await this.nextNumber(tx);
      st.seen = [...st.seen.slice(0, at + 1), { e: hex(head.signed.bytes) }];
      st.ch = {};
      for (const k of set.keys()) st.ch[k] = old[k] ?? old[origin.get(k) ?? k] ?? number;
      if (!set.size) delete st.since; else st.since ??= this.env.now();
      // Files: what is waiting now is held, the rest is let go.
      const others = [...Object.keys(st.f), ...Object.keys(st.up)].filter((k) => !set.has(k)).map((k): [EntryKey, undefined] => [k, undefined]);
      await this.holdFiles(tx, pk, st, [...set, ...others]);
      st.dev = hex(made.entry.bytes);
      for (const c of conflicts) {
        const path = joined(st.path, c.key.slice(2));
        news.conflicts.push({ id: hex(this.env.random(8)), path, ...(c.copy !== undefined ? { copyPath: joined(st.path, c.copy) } : {}) });
      }
      const left = conflicts.filter((c) => c.copy !== undefined);
      if (left.length) tx.put("marks", pk, { ...(await tx.get<Marks>("marks", pk)), ...Object.fromEntries(left.map((c) => [c.key, this.env.now()])) } satisfies Marks);
      await this.trimParts(tx, pk, st);
      delete st.loose;
      tx.put("folder", pk, st);
      if (news.conflicts.length) await this.noteConflicts(tx, news.conflicts);
      news.changed = true;
      return news;
    });
  }

  private async redoOnto(tx: Tx, st: FolderState, changes: Change[], theirs: DirV1, _news: FolderNews): Promise<RedoResult> {
    const r = await redo(changes, theirs, { parts: this.parts(tx), day: (ref) => this.savedAt(ref, st) });
    // A subfolder that was removed here stays if something is in it now.
    for (const [key, ref] of [...r.set]) {
      if (ref || !key.startsWith("d:")) continue;
      const there = await entryOf(theirs, key, this.parts(tx));
      if (there && !(await this.isEmptyHere(tx, childKey(there), joined(st.path, key.slice(2))))) { r.set.delete(key); r.conflicts.push({ key }); }
    }
    return r;
  }

  /**
   * The records between our upload and the head are gone, so whether it was included cannot be
   * followed any more. Look at each file: if it is still exactly as before the upload, the upload was
   * not included, and this device's version is put beside it (R6-6). In every other case it counts as
   * included, and nobody is bothered (T5.15). Only the steps that this device has uploaded itself count.
   * What others had stored between them was theirs to delete, and may be gone from the account.
   */
  private async keepWhatWasNotIncluded(tx: Tx, st: FolderState, at: number, waiting: Change[], theirs: DirV1, r: RedoResult): Promise<void> {
    const parts = this.parts(tx);
    const waits = new Set(waiting.map((c) => c.key));
    const uploaded = new Map<EntryKey, Change>();
    for (let i = 1; i <= at; i++) {
      const step = await compare(await this.seenListing(tx, st.seen[i - 1], st.path), await this.seenListing(tx, st.seen[i], st.path), parts);
      for (const c of step.changes) {
        if (st.seen[i].own === undefined) uploaded.delete(c.key);
        else uploaded.set(c.key, { ...c, before: uploaded.has(c.key) ? uploaded.get(c.key)!.before : c.before });
      }
    }
    for (const c of uploaded.values()) {
      if (!c.after || waits.has(c.key)) continue;
      const now = await entryOf(theirs, c.key, parts);
      const asBefore = c.before ? now !== undefined && sameEntry(now, c.before) : now === undefined;
      if (!asBefore) continue;
      if (c.key.startsWith("d:")) {
        if (!(await this.isEmptyHere(tx, childKey(c.after), joined(st.path, c.key.slice(2))))) r.set.set(c.key, c.after);
      } else if (!parseCopy(c.key)) {
        r.conflicts.push({ key: c.key, copy: await putBeside(r, c.key, c.after, (k) => entryOf(theirs, k, parts), { day: (ref) => this.savedAt(ref, st) }) });
      } else r.set.set(c.key, c.after);
    }
  }

  /** Records this device was about to pin when it stopped: the feed says which of them arrived (D5.6, R6-15). */
  private async takeInPins(tx: Tx, st: FolderState, key: KeyItem | undefined): Promise<boolean> {
    let any = false;
    for (const pin of st.pins ?? []) {
      if (st.seen.some((s) => s.e === pin.e)) continue;
      const signed = signedEntry(unhex(pin.e), this.crypto);
      if (!key?.recs.some((r) => r.i === signed.id) && key?.best?.i !== signed.id && !(await tx.get<PinItem>("pin", pin.o))?.gone) continue;
      st.seen.push({ e: pin.e, own: this.env.now() });
      any = true;
    }
    // Whoever has arrived is in `seen` now, or was. Asking again would report one lost upload twice.
    const open = (st.pins ?? []).filter((p) => !st.seen.some((s) => s.e === p.e));
    for (const p of st.pins ?? []) if (!open.includes(p)) tx.delete("pin", p.o);
    st.pins = open;
    if (!any) return false;
    // Uploads of one device follow each other, so their revisions give the order.
    const revision = (s: Seen) => (s.e ? signedEntry(unhex(s.e), this.crypto).entry.revision : 0);
    st.seen.sort((a, b) => revision(a) - revision(b));
    for (const s of st.seen) delete s.un;
    return true;
  }
  /** Note the records of a group before the first of them is pinned. */
  async aboutToPin(tx: Tx, records: Array<{ object: string; entry: SignedEntry }>): Promise<void> {
    for (const { object, entry } of records) {
      const pk = hex(entry.entry.pk);
      const st = await tx.get<FolderState>("folder", pk);
      if (!st) continue;
      const pins = [...(st.pins ?? []), { o: object, e: hex(entry.bytes) }];
      for (const old of pins.splice(0, Math.max(0, pins.length - 10))) tx.delete("pin", old.o);
      tx.put("folder", pk, { ...st, pins });
      tx.put("pin", object, { pk } satisfies PinItem);
    }
  }
  /** Part of every sync: delete lines of records this device has pinned. */
  async noteEvents(tx: Tx, events: Array<{ id: string; deleted: boolean }>): Promise<void> {
    for (const e of events) {
      if (!e.deleted) continue;
      const pin = await tx.get<PinItem>("pin", e.id);
      if (pin && !pin.gone) tx.put("pin", e.id, { ...pin, gone: 1 } satisfies PinItem);
    }
  }

  /** Put entries back into what this device shows of a folder, for the two folder checks (D5.5). */
  async relist(path: string, entries: Array<[EntryKey, Ref]>, conflicts: string[]): Promise<StoredConflict[]> {
    const pk = hex((await this.keys(path)).publicKey);
    return this.withParts(async (tx) => {
      const { st, entry } = await this.view(tx, pk);
      if (!entry) return [];
      const from = await this.listing(tx, entry, path);
      const set: Array<[EntryKey, Ref]> = [];
      for (const [k, r] of entries) if (!from || !(await entryOf(from, k, this.parts(tx)))) set.push([k, r]);
      if (!set.length) return [];
      const made = await this.build(tx, path, from, set, entry.entry.revision + 1);
      const state: FolderState = st ?? { path, seen: [{ e: hex(entry.bytes) }], dev: "", ch: {}, f: {}, up: {}, fresh: {}, own: [], kept: [] };
      const d = await compare(from, made.dir, this.parts(tx));
      const number = await this.nextNumber(tx);
      for (const c of d.changes) state.ch[c.key] = number;
      await this.holdParts(tx, pk, state, d, blobOf(entry.entry), blobOf(made.entry.entry));
      state.dev = hex(made.entry.bytes);
      state.since ??= this.env.now();
      tx.put("folder", pk, state);
      const told = conflicts.map((p) => ({ id: hex(this.env.random(8)), path: p }));
      if (told.length) await this.noteConflicts(tx, told);
      return told;
    });
  }

  // --- after an upload ------------------------------------------------------------------------

  /** `entry` is stored now, and with it the contents it lists. Saves made meanwhile go on waiting. */
  uploaded(entry: SignedEntry): Promise<void> {
    const pk = hex(entry.entry.pk);
    return this.withParts(async (tx) => {
      const st = await tx.get<FolderState>("folder", pk);
      if (!st) return;
      const e = hex(entry.bytes);
      if (!st.seen.some((s) => s.e === e)) st.seen.push({ e, own: this.env.now() });
      for (const s of st.seen) delete s.un;
      for (const p of st.pins ?? []) if (p.e === e) tx.delete("pin", p.o);
      st.pins = st.pins?.filter((p) => p.e !== e);
      await this.recount(tx, pk, st);
      await this.trimParts(tx, pk, st);
      for (const p of st.kept) await Blobs.markStored(tx, p);
      tx.put("folder", pk, st);
    });
  }

  /** The upload is certain not to have lost: the device need not remember what was before it (D5.8). */
  async confirm(pk: string, tenMinutesAgo: number): Promise<boolean> {
    return this.withParts(async (tx) => {
      const st = await tx.get<FolderState>("folder", pk);
      if (!st) return true;
      const head = headOf(await tx.get<KeyItem>("key", pk), this.crypto);
      const last = st.seen[st.seen.length - 1];
      if (!head || last.e !== hex(head.signed.bytes) || st.seen.some((s) => s.own !== undefined && s.own > tenMinutesAgo)) return false;
      if (!isWaiting(st)) { await this.drop(tx, pk, st); return true; }
      if (st.seen.length === 1 && last.own === undefined && !st.pins?.length) return true;
      st.seen = [last];
      delete last.own;
      for (const p of st.pins ?? []) tx.delete("pin", p.o);
      delete st.pins;
      for (const [key, hash] of Object.entries(st.up)) await Blobs.release(tx, hash, `${pk}|${key}`);
      st.up = {};
      await this.trimParts(tx, pk, st);
      tx.put("folder", pk, st);
      return true;
    });
  }

  /** Nothing in the shown version differs from the last seen one: then it is not waiting. */
  settleUnchanged(pk: string): Promise<void> {
    return this.withParts(async (tx) => {
      const st = await tx.get<FolderState>("folder", pk);
      const last = st?.seen[st.seen.length - 1];
      if (!st || !last?.e || last.gone || !isWaiting(st)) return;
      const { changes } = await compare(await this.listing(tx, last.e, st.path), await this.listing(tx, st.dev, st.path), this.parts(tx));
      if (changes.length) return;
      st.dev = last.e;
      await this.recount(tx, pk, st);
      await this.trimParts(tx, pk, st);
      tx.put("folder", pk, st);
    });
  }

  /** This device's version goes on top of a stored one whose listing is gone for good. Only on the app's word. */
  overrule(pk: string): Promise<{ previousRevision: number; newRevision: number } | undefined> {
    return this.state.transact(async (tx) => {
      const { st, key, entry } = await this.view(tx, pk);
      const head = headOf(key, this.crypto);
      if (!st || !head || !entry) return undefined;
      const keys = await this.keys(st.path);
      const pair = await this.crypto.newKeyPairEd25519(keys.writeKey!);
      const revision = Math.max(head.signed.entry.revision, entry.entry.revision) + 1;
      st.dev = hex(signedEntry(await createRegistryEntry(pair, entry.entry.data, revision, this.crypto), this.crypto).bytes);
      st.seen = [{ e: hex(head.signed.bytes), gone: 1 }];
      st.since ??= this.env.now();
      tx.put("folder", pk, st);
      return { previousRevision: head.signed.entry.revision, newRevision: revision };
    });
  }
}
const parseCopy = (key: EntryKey) => parseConflictCopyName(key.slice(2)) !== undefined;
