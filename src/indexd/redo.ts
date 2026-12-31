/**
 * Putting changes that were made on an older version of a folder onto a newer one (D5.5).
 *
 * The changes are found by comparing versions, not by repeating calls: that survives a restart, covers
 * every method of FS5, and is the only way to notice that both devices changed the same file. Nothing
 * that was saved is thrown away: if both changed a file, the stored one keeps the name and this
 * device's is put beside it.
 */
import type { DirV1, FileRef } from "../fs/dirv1/types.js";
import { entryOf, sameContent, sameEntry, type Change, type EntryKey, type Parts, type Ref } from "./listing.js";
import { hex } from "./records.js";

/**
 * The name of a conflict copy. FIXED FOR EVER (OD7), because apps recognise the copies by it:
 *
 *   <name> (conflict YYYY-MM-DD xxxx).<extension>        a (conflict 2026-12-21 3f9c).txt
 *
 * The day (UTC) on which this device saved the file, and the beginning of its content hash: four
 * characters, more only if that name is taken by other content. So one conflict always gives one name.
 */
const COPY = /^(.+) \(conflict (\d{4}-\d{2}-\d{2}) ([0-9a-f]{4,64})\)(\.[^.]+)?$/s;

/** Is it the name of a conflict copy? A file a user has named like this by hand is recognised as well. */
export function parseConflictCopyName(name: string): { originalName: string; date: string } | undefined {
  const m = COPY.exec(name);
  return m ? { originalName: m[1] + (m[4] ?? ""), date: m[2] } : undefined;
}

export function conflictCopyName(name: string, day: string, hash: string, taken: (name: string) => boolean): string {
  name = parseConflictCopyName(name)?.originalName ?? name; // a copy of a copy is named after the original
  const dot = name.lastIndexOf(".");
  const cut = dot > 0 && dot < name.length - 1 ? dot : name.length;
  for (let digits = 4; ; digits++) {
    const copy = `${name.slice(0, cut)} (conflict ${day} ${hash.slice(0, digits)})${name.slice(cut)}`;
    if (digits >= hash.length || !taken(copy)) return copy;
  }
}

export interface Conflict {
  key: EntryKey;
  /** Name of the copy. Without it nothing was copied: a delete was not carried out. */
  copy?: string;
}
export interface RedoResult {
  /** What to change in the newer version. */
  set: Map<EntryKey, Ref | undefined>;
  conflicts: Conflict[];
  /** Entries that are there under another name than the change they come from. */
  origin: Map<EntryKey, EntryKey>;
}
export interface RedoContext {
  parts: Parts;
  /** When this device saved an entry, in ms: the time in it, or that of the folder's first waiting change. */
  day: (ref: Ref) => number;
}
export const dayName = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Put `changes` (base to this device's version) onto `theirs`. */
export async function redo(changes: Change[], theirs: DirV1 | undefined, ctx: RedoContext): Promise<RedoResult> {
  const result: RedoResult = { set: new Map(), conflicts: [], origin: new Map() };
  const there = async (key: EntryKey) => (theirs ? entryOf(theirs, key, ctx.parts) : undefined);
  for (const { key, before, after: mine } of changes) {
    const now = await there(key);
    if (key.startsWith("d:")) {
      // Whether a removed subfolder has been filled meanwhile is not visible here: see the folder checks.
      if (mine ? !now : now) result.set.set(key, mine);
      continue;
    }
    const untouched = now && before && sameEntry(now, before);
    if (!mine) {
      if (untouched) result.set.set(key, undefined);
      else if (now) result.conflicts.push({ key }); // never delete a version this device has not seen
    } else if (!now || untouched) {
      result.set.set(key, mine);
    } else if (!sameContent(now, mine)) {
      const copy = await putBeside(result, key, mine, there, ctx);
      result.conflicts.push({ key, copy });
    }
  }
  return result;
}

/** Add `ref` as a conflict copy of `key`. Answers the copy's name. */
export async function putBeside(result: RedoResult, key: EntryKey, ref: Ref, there: (key: EntryKey) => Promise<Ref | undefined>, ctx: Pick<RedoContext, "day">): Promise<string> {
  const hash = hex((ref as FileRef).hash);
  const day = dayName(ctx.day(ref));
  const occupied = new Set<string>();
  for (;;) {
    const name = conflictCopyName(key.slice(2), day, hash, (n) => occupied.has(n));
    const at = `f:${name}`;
    const other = result.set.get(at) ?? (await there(at));
    if (other && !sameEntry(other, ref) && !occupied.has(name)) { occupied.add(name); continue; }
    if (!other) { result.set.set(at, ref); result.origin.set(at, key); }
    return name;
  }
}
