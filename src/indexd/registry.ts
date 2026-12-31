/**
 * Storing folder versions in the account, and telling what became of them (D7).
 *
 * Every version is a record object of its own; nothing is changed in place, because the indexer checks
 * nothing (N2). A version is stored only if the stored head is EXACTLY the one it was built on, tested
 * before anything is sent and again just before the records are pinned. Two devices inside that last
 * moment can still both succeed; `relation` finds out afterwards (D7.5).
 */
import { DELETE_EVENTS_STAY, GROUP_MAX_BYTES, REQUESTS_AT_ONCE, profileFor, sentBytes } from "./assumed.js";
import { isConstant, type Blobs } from "./blobs.js";
import { inParallel, sleep, type Env } from "./env.js";
import { PortError } from "./errors.js";
import { applyEvent, headOf, type KeyItem, type PreparedEvent } from "./index-store.js";
import type { SentObject, Upload } from "./port.js";
import { NO_ENTRY, encodeBlobRecord, encodeRegistryRecord, hex, unhex, type SignedEntry } from "./records.js";

/** From the first check to the last pin (R2-6). Far below the 24 hours in which cleanup spares what is new. */
export const GROUP_LIMIT_MS = 10 * 60_000;
/** The last check may be this old when a record is pinned. */
const CHECK_AGE_MS = 30_000;
/** Of an object this device has just pinned: younger than anything, until the feed says when it was. */
export const JUST_NOW = Number.MAX_SAFE_INTEGER;

export interface GroupEntry {
  entry: SignedEntry;
  /** The stored version this one was built on; none for a new folder. */
  base: SignedEntry | undefined;
  /** Something that was listed is not listed any more. */
  removes: boolean;
  /** How deep the folder is; the root is 0. */
  depth: number;
}
export interface GroupBlob {
  hash: string;
  size: number;
  bytes?: () => Promise<Uint8Array>;
  /** Its data was sent before (large files, D5.6). */
  sent?: SentObject;
}
export interface Group {
  entries: GroupEntry[];
  blobs: GroupBlob[];
}
export interface GroupHooks {
  /** Before every step: is this tab still the one that may do this (D5.12 b)? */
  step?(): Promise<void>;
  /** With both checks: the folder checks, and whether it is still the same account. */
  check?(second: boolean): Promise<void>;
  /** The objects of the records, before the first of them is pinned: after a crash the feed says which arrived. */
  records?(records: Array<{ object: string; entry: SignedEntry }>): Promise<void>;
  signal?: AbortSignal;
}
export interface StoredGroup {
  stored: SignedEntry[];
  /** Object IDs of the records, in the same order. */
  objects: string[];
  sentBytes: number;
  sendMs: number;
}

const CONFLICT = Symbol("revision conflict");
/** FS5 repeats a change whose error contains "revision" and "low"; nothing in it may sound like absence (B4). */
export const revisionConflict = (): Error =>
  Object.assign(new Error("Registry revision too low: a newer entry was committed first"), { [CONFLICT]: true });
export const isRevisionConflict = (e: unknown): boolean => (e as any)?.[CONFLICT] === true;

/** A group that does not fit into the time limit even when it is tried again. */
export class TooSlowError extends Error {
  constructor() { super("the upload takes longer than ten minutes"); }
}

/** Time since a moment, taking the larger of the two clocks: a sleeping laptop stops one of them. */
export function stopwatch(env: Env): () => number {
  const [wall, mono] = [env.now(), env.monotonic()];
  return () => Math.max(env.now() - wall, env.monotonic() - mono);
}

/**
 * What the head of a key has to do with an entry we know was stored:
 * `same`, `descends` (was built on it, directly or not), `other` (certainly not: it lost a clash), or
 * `unknown` (the records in between have been cleaned up).
 */
export function relation(key: KeyItem | undefined, target: SignedEntry): "same" | "descends" | "other" | "unknown" {
  if (!key?.best) return "unknown";
  if (key.best.i === target.id) return "same";
  const revisionOf = (entry: string) => { let n = 0; for (let i = 0; i < 8; i++) n += parseInt(entry.slice(68 + 2 * i, 70 + 2 * i), 16) * 256 ** i; return n; };
  let at: { e: string; p: string } = key.best;
  for (;;) {
    const revision = revisionOf(at.e);
    if (at.p === target.id) return "descends";
    // An entry always has a higher revision than the one it was built on.
    if (revision <= target.entry.revision + 1 || at.p === hex(NO_ENTRY)) return "other";
    const next = key.recs.find((r) => r.i === at.p);
    if (!next) return "unknown";
    at = next;
  }
}

/** The order of the records (D7.4 step 5): new folders deepest first, then what only adds, then what removes, deepest first. */
export function pinOrder(entries: readonly GroupEntry[]): GroupEntry[] {
  const rank = (e: GroupEntry) => (e.base === undefined ? 0 : e.removes ? 2 : 1);
  return [...entries].sort((a, b) => rank(a) - rank(b) || b.depth - a.depth);
}

/**
 * Store a group: all of it, or (after a failure between the pins) a beginning of it that is complete
 * in itself. A failure carries what was stored in `stored`.
 */
export async function storeGroup(blobs: Blobs, group: Group, hooks: GroupHooks = {}): Promise<StoredGroup> {
  for (let attempt = 0; ; attempt++) {
    const result = await tryToStore(blobs, group, hooks);
    if (result) return result;
    if (attempt >= 1) throw new TooSlowError();
  }
}

async function tryToStore(blobs: Blobs, group: Group, hooks: GroupHooks): Promise<StoredGroup | undefined> {
  const { state, sync, env, crypto } = blobs;
  const { port } = sync;
  const step = async () => { if (hooks.signal?.aborted) throw hooks.signal.reason; await hooks.step?.(); };
  const isNew = group.entries.some((e) => !e.base);

  /** The stored head must be the base, byte for byte; or our own entry: then this is a repeat. */
  const done = new Set<string>();
  const checkBases = async () => {
    for (const { entry, base } of group.entries) {
      const head = headOf(await state.get<KeyItem>("key", hex(entry.entry.pk)), crypto)?.signed;
      if (head?.id === entry.id) done.add(entry.id);
      else if (head?.id !== base?.id) throw revisionConflict();
    }
  };

  // 1. and 2.
  await step();
  const elapsed = stopwatch(env);
  if (isNew) await sync.settle(hooks.signal); // "there is none" has to be certain
  await sync.sync(hooks.signal);
  await checkBases();
  await hooks.check?.(false);
  const open = group.entries.filter((e) => !done.has(e.entry.id));
  if (open.length === 0) return { stored: group.entries.map((e) => e.entry), objects: [], sentBytes: 0, sendMs: 0 };

  // 3. Everything is sent afresh, never taken from an older object: cleanup elsewhere may be about to delete that (D4.6).
  await step();
  const order = pinOrder(open);
  const toSend = group.blobs.filter((b) => !b.sent && !isConstant(b.hash));
  const items: Upload[] = [];
  for (const b of toSend) items.push({ data: await b.bytes!(), metadata: encodeBlobRecord(unhex(b.hash), b.size) });
  for (const { entry, base } of order) items.push({ data: entry.bytes, metadata: encodeRegistryRecord(entry.bytes, base ? unhex(base.id) : NO_ENTRY) });
  const total = items.reduce((n, i) => n + i.data.length, 0);
  const profile = profileFor(total);
  const sending = stopwatch(env);
  let sent: SentObject[];
  try {
    sent = await port.send(items, profile, GROUP_LIMIT_MS, hooks.signal);
  } catch (e) {
    if (elapsed() >= GROUP_LIMIT_MS) return undefined;
    throw e;
  }
  const sendMs = sending();
  const records = sent.slice(toSend.length).map((object, i) => ({ object, entry: order[i].entry }));
  const contents = [...toSend.map((b, i) => ({ blob: b, object: sent[i] })), ...group.blobs.filter((b) => b.sent).map((b) => ({ blob: b, object: b.sent! }))];
  await step();
  await inParallel(contents, REQUESTS_AT_ONCE, ({ object }) => port.pin(object, hooks.signal));
  await remember(blobs, contents.map(({ blob, object }) => ({ id: object.id, deleted: false, item: { k: "b" as const, h: blob.hash, s: blob.size, c: JUST_NOW } })));

  // 4. Not too soon after the first check: a record that a slab repair had hidden is seen now.
  const secondCheck = async (): Promise<boolean> => {
    if (elapsed() >= GROUP_LIMIT_MS) return false;
    await sync.sync(hooks.signal);
    await checkBases();
    await hooks.check?.(true);
    return true;
  };
  const rest = sync.settleMs - elapsed();
  if (rest > 0) await sleep(env, rest, hooks.signal, "write");
  await step();
  if (!(await secondCheck())) return undefined;
  let checked = stopwatch(env);

  // 5. One after the other, in the order that is right at every moment.
  if (DELETE_EVENTS_STAY) await hooks.records?.(records.map((r) => ({ object: r.object.id, entry: r.entry })));
  const stored: SignedEntry[] = [];
  const objects: string[] = [];
  try {
    for (const { object, entry } of records) {
      await step();
      if (elapsed() >= GROUP_LIMIT_MS || (checked() > CHECK_AGE_MS && !(await secondCheck()))) {
        // Nothing of this attempt is pinned after this; the next one sends everything again.
        if (stored.length === 0) return undefined;
        throw new PortError("unavailable", "interrupted between two records");
      }
      if (checked() > CHECK_AGE_MS) checked = stopwatch(env);
      if (done.has(entry.id)) continue; // the feed has just shown it: an earlier attempt had arrived
      await port.pin(object, hooks.signal);
      stored.push(entry);
      objects.push(object.id);
      // 6.
      const base = group.entries.find((e) => e.entry === entry)!.base;
      await remember(blobs, [{ id: object.id, deleted: false, item: { k: "r", pk: hex(entry.entry.pk), e: entry.id, c: JUST_NOW }, record: { o: object.id, e: hex(entry.bytes), i: entry.id, p: base?.id ?? hex(NO_ENTRY), c: JUST_NOW } }]);
    }
  } catch (e) {
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { stored, objects });
  }
  return { stored: [...group.entries.filter((e) => done.has(e.entry.id)).map((e) => e.entry), ...stored], objects, sentBytes: sentBytes(total, profile), sendMs };
}

/** What this device has just pinned goes into its index; the feed corrects the times later. */
const remember = (blobs: Blobs, events: PreparedEvent[]): Promise<void> =>
  blobs.state.transact(async (tx) => { for (const e of events) await applyEvent(tx, e, blobs.crypto); });

/** How much one group may hold on a connection this fast (D5.6): what is sent in three minutes, at least one small slab. */
export const groupLimit = (bytesPerMs: number | undefined, ms: number, least: number): number =>
  Math.min(GROUP_MAX_BYTES, Math.max(least, bytesPerMs === undefined ? GROUP_MAX_BYTES : bytesPerMs * ms));
