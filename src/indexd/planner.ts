/**
 * What goes up next (D5.6): everything that is waiting, as far as it fits into one group, and in an order
 * in which nothing is ever missing on the network.
 *
 * "Additions first, removals last" (R6-9): a removal goes only when everything that was added before it
 * on this device is stored, so a moved file is always in at least one folder. What cannot go yet stays
 * waiting; its folder is then stored as a PARTIAL version, the stored one plus some of the changes.
 */
import type { FileRef } from "../fs/dirv1/types.js";
import { SEND_LARGE_FILES_AHEAD } from "./assumed.js";
import { Blobs, isConstant, type FileItem } from "./blobs.js";
import { childKey, depthOf, isWaiting, type FolderState, type Folders } from "./folders.js";
import { compare, plainHash, type Change, type Difference } from "./listing.js";
import type { SentObject } from "./port.js";
import { pinOrder, type Group, type GroupBlob, type GroupEntry } from "./registry.js";
import { blobOf, hex, signedEntry, unhex, type SignedEntry } from "./records.js";
import { createRegistryEntry } from "../registry/entry.js";
import type { DirV1 } from "../fs/dirv1/types.js";

/** Holds the contents of a group on the device while it is being sent, whatever is saved meanwhile. */
export const UPLOAD_OWNER = "upload";

export interface PlanOptions {
  /** The most file bytes in this group. */
  limit: number;
  /** Folders whose stored version cannot be read at the moment. */
  unreadable: ReadonlySet<string>;
  /** Large files whose data has been sent already. */
  ahead: ReadonlyMap<string, SentObject>;
  /** The account is full: only what removes something (R6-8). */
  removalsOnly?: boolean;
}
export interface Plan {
  group: Group;
  /** Bytes to send, records included. */
  bytes: number;
  paths: Map<string, string>;
  /** Additions were left out because the group is full: another one should follow. */
  more: boolean;
  /** Something is left waiting for another reason. */
  left: boolean;
  /** Large files whose data has to be sent before the group that lists them. */
  large: Array<{ hash: string; size: number }>;
  removes: boolean;
}

interface Item {
  c: Change;
  /** The save it comes from. */
  no: number;
  adds: boolean;
  /** Content that has to be sent for it. */
  hash?: string;
  size: number;
  out: boolean;
}
interface Candidate {
  pk: string;
  st: FolderState;
  depth: number;
  base: SignedEntry | undefined;
  baseListing: DirV1 | undefined;
  dev: SignedEntry;
  diff: Difference;
  items: Item[];
}

export async function plan(folders: Folders, o: PlanOptions): Promise<Plan | undefined> {
  const names = (await folders.state.all<FolderState>("folder")).filter(([, st]) => isWaiting(st) && !st.loose).map(([pk]) => pk);
  return folders.withParts(async (tx) => {
    const parts = folders.parts(tx);
    const all: Candidate[] = [];
    let blockedBefore = Infinity; // nothing that was removed after this save may go
    let left = false;
    for (const pk of names) {
      const st = await tx.get<FolderState>("folder", pk);
      if (!st || !isWaiting(st) || st.loose) continue;
      if (o.unreadable.has(pk)) { left = true; blockedBefore = Math.min(blockedBefore, ...Object.values(st.ch)); continue; }
      const last = st.seen[st.seen.length - 1];
      const baseListing = await folders.seenListing(tx, last, st.path);
      const diff = await compare(baseListing, await folders.listing(tx, st.dev, st.path), parts);
      const listed = new Set(diff.changes.flatMap((c) => (c.before && !("link" in c.before) ? [hex(c.before.hash)] : [])));
      const items: Item[] = [];
      for (const c of diff.changes) {
        const item: Item = { c, no: st.ch[c.key] ?? 0, adds: !!c.after, size: 0, out: false };
        if (c.after && !("link" in c.after)) {
          const hash = hex(c.after.hash);
          // What the version it was built on lists already is in the account (D8.2).
          if (!isConstant(hash) && !listed.has(hash)) { item.hash = hash; item.size = (await tx.get<FileItem>("file", hash))?.s ?? Number(c.after.size); }
        }
        items.push(item);
      }
      all.push({ pk, st, depth: depthOf(st.path), base: last.e ? signedEntry(unhex(last.e), folders.crypto) : undefined, baseListing, dev: signedEntry(unhex(st.dev), folders.crypto), diff, items });
    }
    if (!all.length) return undefined;

    // Which additions fit.
    const large = new Map<string, number>();
    const taken = new Set<string>();
    let bytes = 0;
    let more = false;
    const unreadableNew = (c: Change) => { const k = c.after && childKey(c.after); return k !== undefined && o.unreadable.has(k); };
    const adds = all.flatMap((f) => f.items.filter((i) => i.adds).map((i) => i)).sort((a, b) => a.no - b.no);
    for (const i of adds) {
      if (o.removalsOnly || (!i.c.before && unreadableNew(i.c))) { i.out = true; left = true; continue; }
      if (!i.hash || taken.has(i.hash)) continue;
      if (o.ahead.has(i.hash)) { taken.add(i.hash); continue; }
      if (SEND_LARGE_FILES_AHEAD && i.size > o.limit) { i.out = true; left = true; large.set(i.hash, i.size); continue; }
      if (more || (bytes > 0 && bytes + i.size > o.limit)) { i.out = true; more = true; continue; }
      taken.add(i.hash);
      bytes += i.size;
    }

    // Which removals may go. Leaving something out can only forbid more, so this comes to an end.
    const byPk = new Map(all.map((f) => [f.pk, f]));
    const included = (f: Candidate) => f.items.filter((i) => !i.out);
    const removing = (i: Item) => !i.adds || replacesWaiting(i);
    const plain = (r: unknown) => (r && !("link" in (r as object)) ? plainHash(r as FileRef) : undefined);
    const waitingContent = new Map<string, Array<{ i: Item; f: Candidate }>>();
    for (const f of all) for (const i of f.items) if (i.adds) { const h = plain(i.c.after); if (h) waitingContent.set(h, [...(waitingContent.get(h) ?? []), { i, f }]); }
    /** A file is replaced whose old content also waits elsewhere (a log that is copied and begun anew). */
    function replacesWaiting(i: Item): boolean { const h = i.adds ? plain(i.c.before) : undefined; return h !== undefined && waitingContent.has(h); }
    // A content that waits elsewhere must arrive there before it goes here, however often it has been moved
    // since. Two files that were exchanged by saving each under the other's name wait for each other that
    // way; then the numbers of the saves decide.
    let order: Candidate[] = [];
    const before = all.map((f) => f.items.map((i) => i.out));
    const settle = (byNumber: boolean) => { for (let again = true; again; ) {
      again = false;
      const entries = all.map((f) => ({ f, e: { entry: f.dev, base: f.base, removes: included(f).some(removing), depth: f.depth } satisfies GroupEntry }));
      order = pinOrder(entries.map((x) => x.e)).map((e) => entries.find((x) => x.e === e)!.f);
      let limit = blockedBefore;
      if (!o.removalsOnly) for (const i of adds) if (i.out) limit = Math.min(limit, i.no);
      for (let at = order.length - 1; at >= 0; at--) {
        const f = order[at];
        const later = new Set(order.slice(at + 1));
        for (const i of included(f)) {
          if (!removing(i)) continue;
          let no = false;
          const old = plain(i.c.before);
          no = old !== undefined && (waitingContent.get(old) ?? []).some((w) => w.i !== i && (w.i.out || later.has(w.f)) && (!byNumber || w.i.no <= i.no));
          if (!i.adds && !o.removalsOnly) no ||= i.no > limit;
          // A folder goes only when what was removed from it is stored too.
          const child = i.c.before && !i.c.after ? childKey(i.c.before) : undefined;
          const c = child !== undefined ? byPk.get(child) : undefined;
          if (child !== undefined && (o.unreadable.has(child) || c?.items.some((x) => x.out))) no = true;
          if (no) { i.out = true; left = true; again = true; }
        }
        if (again) break;
        for (const i of included(f)) if (i.adds && !o.removalsOnly) limit = Math.min(limit, i.no);
      }
    } };
    const leftBefore = left;
    settle(false);
    // With removals only no addition goes, so there is nothing to exchange, and what is needed elsewhere stays.
    if (!o.removalsOnly && !all.some((f) => included(f).length) && before.some((f) => f.includes(false))) {
      all.forEach((f, n) => f.items.forEach((i, m) => { i.out = before[n][m]; }));
      left = leftBefore;
      settle(true);
    }

    // The versions to store.
    const group: Group = { entries: [], blobs: [] };
    const paths = new Map<string, string>();
    const blobs = new Map<string, GroupBlob>();
    let removes = false;
    const local = (hash: string, size: number): GroupBlob => ({ hash, size, bytes: async () => (await folders.blobs.local(hash)) ?? folders.blobs.read(hash) });
    const hold = async (hash: string) => { await Blobs.hold(tx, hash, UPLOAD_OWNER, false); };
    for (const f of order) {
      const inc = included(f);
      if (o.removalsOnly && (!f.base || !inc.length)) continue;
      // A version put in the place of one that is gone goes up even if it lists nothing.
      const replaces = f.st.seen[f.st.seen.length - 1].gone && inc.length === f.items.length;
      if (f.base && !inc.length && !replaces) continue;
      let entry = f.dev;
      let added = f.diff.added;
      if (inc.length < f.items.length) {
        const revision = (f.base?.entry.revision ?? 0) + 1;
        const made = await folders.build(tx, f.st.path, f.baseListing, inc.map((i) => [i.c.key, i.c.after]), revision);
        entry = made.entry;
        added = (await compare(f.baseListing, made.dir, parts)).added;
        // This device's version stays above every partial one.
        if (f.dev.entry.revision <= revision) {
          const pair = await folders.crypto.newKeyPairEd25519((await folders.keys(f.st.path)).writeKey!);
          f.st.dev = hex(signedEntry(await createRegistryEntry(pair, f.dev.entry.data, revision + 1, folders.crypto), folders.crypto).bytes);
        }
        for (const p of made.parts) if (!isConstant(p) && !f.st.own.includes(p) && !f.st.kept.includes(p)) { await Blobs.hold(tx, p, `${f.pk}#`, false); f.st.own.push(p); }
        tx.put("folder", f.pk, f.st);
      }
      for (const p of [...added, blobOf(entry.entry)]) if (!isConstant(p) && !blobs.has(p)) {
        const size = (await tx.get<FileItem>("file", p))?.s ?? 0;
        blobs.set(p, local(p, size));
        bytes += size;
        await hold(p);
      }
      for (const i of inc) if (i.hash && !blobs.has(i.hash)) {
        const sent = o.ahead.get(i.hash);
        blobs.set(i.hash, sent ? { hash: i.hash, size: i.size, sent } : local(i.hash, i.size));
        await hold(i.hash);
      }
      const isRemoving = inc.some(removing);
      removes ||= inc.some((i) => !i.adds);
      group.entries.push({ entry, base: f.base, removes: isRemoving, depth: f.depth });
      paths.set(f.pk, f.st.path);
      bytes += entry.bytes.length;
    }
    group.blobs = [...blobs.values()];
    return { group, bytes, paths, more, left: left || more, large: [...large].map(([hash, size]) => ({ hash, size })), removes };
  });
}

/** Let go of what an upload has held, also one that was interrupted. */
export async function releaseUpload(folders: Folders): Promise<void> {
  const held = (await folders.state.all<FileItem>("file")).filter(([, i]) => UPLOAD_OWNER in i.r).map(([h]) => h);
  if (held.length) await folders.state.transact(async (tx) => { for (const h of held) await Blobs.release(tx, h, UPLOAD_OWNER); });
}
