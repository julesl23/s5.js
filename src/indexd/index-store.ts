/**
 * The index: which objects of the account hold which blob, and which records there are for each
 * registry key (D4.2). Learned from the feed alone, so it can be made again on any device. All of it
 * lives in the device's storage, shared by its tabs; the functions here work inside a transaction.
 *
 *   obj  <object id>  what the object is, to apply a delete line (P3)
 *   blob <hash>       the objects that hold it
 *   key  <public key> the records of a registry key, and the highest entry ever seen for it
 */
import type { CryptoImplementation } from "../api/crypto.js";
import { verifyRegistryEntry } from "../registry/entry.js";
import type { Tx } from "./local-store.js";
import type { FeedEvent } from "./port.js";
import { beats, decodeRecord, hex, signedEntry, unhex, type SignedEntry } from "./records.js";

export type ObjectItem =
  | { k: "b"; h: string; s: number; c: number }
  | { k: "r"; pk: string; e: string; c: number }
  /** foreign, from a newer release, or a record whose signature is wrong: never read, never deleted */
  | { k: "f" | "n" | "x"; c: number };

export interface KeyRecord {
  /** Object ID. */
  o: string;
  /** The entry, hex, and its hash. */
  e: string;
  i: string;
  /** The hash of the entry it was built on, hex. */
  p: string;
  c: number;
}
export interface KeyItem {
  recs: KeyRecord[];
  /** The highest entry ever seen, and what it was built on. Never forgotten (D4.3 d). */
  best?: { e: string; i: string; p: string };
}
export type BlobItem = Array<[objectId: string, createdAt: number]>;

/** The head of a registry key: the entry that counts, and its record if one is there now. */
export interface Head {
  signed: SignedEntry;
  prev: string;
  record?: KeyRecord;
}

/** A feed line, with everything done that takes time. */
export interface PreparedEvent {
  id: string;
  deleted: boolean;
  item?: ObjectItem;
  record?: KeyRecord;
}

export async function prepareEvent(e: FeedEvent, crypto: CryptoImplementation): Promise<PreparedEvent> {
  if (e.deleted || !e.object) return { id: e.id, deleted: true };
  const c = e.object.createdAt;
  const r = decodeRecord(e.object.metadata);
  if (r.kind === "blob") return { id: e.id, deleted: false, item: { k: "b", h: hex(r.hash), s: r.size, c } };
  if (r.kind === "registry") {
    const signed = signedEntry(r.entry, crypto);
    const ok = await verifyRegistryEntry(signed.entry, crypto).catch(() => false);
    if (!ok) return { id: e.id, deleted: false, item: { k: "x", c } };
    return {
      id: e.id,
      deleted: false,
      item: { k: "r", pk: hex(signed.entry.pk), e: signed.id, c },
      record: { o: e.id, e: hex(signed.bytes), i: signed.id, p: hex(r.prev), c },
    };
  }
  return { id: e.id, deleted: false, item: { k: r.kind === "newer" ? "n" : "f", c } };
}

/** Take one line in. Answers the registry key it was about, if any. */
export async function applyEvent(tx: Tx, e: PreparedEvent, crypto: CryptoImplementation): Promise<string | undefined> {
  const known = await tx.get<ObjectItem>("obj", e.id);
  if (e.deleted) return known && forget(tx, e.id, known);
  if (known) {
    // Moved to another place; an object never changes what it is. Of one that this device has pinned
    // itself the feed says now when that was, by the indexer's clock.
    const c = e.item!.c;
    if (known.c === c) return undefined;
    tx.put("obj", e.id, { ...known, c });
    if (known.k === "b") tx.put("blob", known.h, ((await tx.get<BlobItem>("blob", known.h)) ?? []).map(([id, at]) => [id, id === e.id ? c : at]));
    if (known.k === "r") {
      const key = await tx.get<KeyItem>("key", known.pk);
      if (key) tx.put("key", known.pk, { ...key, recs: key.recs.map((r) => (r.o === e.id ? { ...r, c } : r)) });
    }
    return undefined;
  }
  const item = e.item!;
  tx.put("obj", e.id, item);
  if (item.k === "b") {
    const list = (await tx.get<BlobItem>("blob", item.h)) ?? [];
    tx.put("blob", item.h, [...list.filter(([id]) => id !== e.id), [e.id, item.c]]);
  } else if (item.k === "r") {
    const key: KeyItem = (await tx.get<KeyItem>("key", item.pk)) ?? { recs: [] };
    const record = e.record!;
    const best = key.best && signedEntry(unhex(key.best.e), crypto);
    if (!best || beats(signedEntry(unhex(record.e), crypto), best)) key.best = { e: record.e, i: record.i, p: record.p };
    tx.put("key", item.pk, { recs: [...key.recs.filter((r) => r.o !== e.id), record], best: key.best } satisfies KeyItem);
    return item.pk;
  } else if (item.k === "n") {
    tx.put("meta", "newer", [...((await tx.get<string[]>("meta", "newer")) ?? []), e.id]);
  }
  return undefined;
}

/** The object is gone. */
export async function forget(tx: Tx, id: string, item?: ObjectItem): Promise<string | undefined> {
  item ??= await tx.get<ObjectItem>("obj", id);
  if (!item) return undefined;
  tx.delete("obj", id);
  if (item.k === "b") {
    const left = ((await tx.get<BlobItem>("blob", item.h)) ?? []).filter(([o]) => o !== id);
    left.length ? tx.put("blob", item.h, left) : tx.delete("blob", item.h);
  } else if (item.k === "r") {
    const key = await tx.get<KeyItem>("key", item.pk);
    if (key) tx.put("key", item.pk, { ...key, recs: key.recs.filter((r) => r.o !== id) });
    return item.pk;
  } else if (item.k === "n") {
    tx.put("meta", "newer", ((await tx.get<string[]>("meta", "newer")) ?? []).filter((o) => o !== id));
  }
  return undefined;
}

/** The entry that counts for a key (D7.3): of all that are listed and the highest ever seen. */
export function headOf(key: KeyItem | undefined, crypto: CryptoImplementation): Head | undefined {
  if (!key?.best) return undefined;
  const { best } = key;
  // `best` is at least as high as every record in the list.
  return { signed: signedEntry(unhex(best.e), crypto), prev: best.p, record: key.recs.find((r) => r.i === best.i) };
}
