/**
 * Which objects of the account nobody needs any more (D8). When in doubt, nothing is deleted.
 *
 * Roots are the records of EVERY key, not what can be reached from the root folder (old large folders do
 * not record their subfolders' keys): the head for ever, and a replaced version until the one that
 * replaced it is older than the floor. Ages are measured between times of the indexer alone (D8.3).
 */
import type { CryptoImplementation } from "../api/crypto.js";
import { isS5BlobNotFoundError } from "../identity/errors.js";
import { isConstant, type Blobs } from "./blobs.js";
import { sleep, type Env } from "./env.js";
import { isPortError } from "./errors.js";
import { forget, type BlobItem, type KeyItem, type ObjectItem } from "./index-store.js";
import { contentsOf, decodeListing } from "./listing.js";
import { beats, blobOf, hex, signedEntry, unhex } from "./records.js";
import { JUST_NOW } from "./registry.js";
import type { CursorItem } from "./sync.js";

export const FLOOR_MS = 24 * 3600_000;
export const FLOOR_MIN_MS = 3600_000;

/** Cleanup stops, and nothing is deleted (D8.1). */
export class CleanupStopped extends Error {
  constructor(readonly reason: "newer-release" | "folder-unreadable", readonly publicKey?: string) { super(`cleanup stopped: ${reason}`); }
}
export interface Budget {
  /** Throws or answers `false` when the time is up. */
  left(): Promise<boolean>;
}

export class Collector {
  /** Contents of listings, by hash; they never change. */
  private readonly marks = new Map<string, { parts: string[]; files: string[] }>();
  constructor(
    private readonly blobs: Blobs,
    private readonly crypto: CryptoImplementation,
    private readonly env: Env,
    readonly floorMs: number,
    /** The root folder's key, and what its listing is encrypted with. */
    private readonly root: { publicKey: string; encryptionKey: Uint8Array }
  ) {}

  private get state() { return this.blobs.state; }
  private get sync() { return this.blobs.sync; }

  /** The newest time of the indexer. Without news the feed does not say what time it is there, so an object is pinned once more. */
  async indexerTime(): Promise<number> {
    const live = (await this.state.all<ObjectItem>("obj")).find(([, o]) => o.k === "b") ?? (await this.state.all<ObjectItem>("obj")).find(([, o]) => o.k === "r");
    if (live) {
      try { await this.sync.port.touch(live[0]); } catch (e) { if (!isPortError(e, "gone", "held", "forbidden")) throw e; }
      await this.sync.settle();
      await sleep(this.env, this.sync.settleMs, undefined, "write");
      await this.sync.sync();
    }
    return (await this.state.get<CursorItem>("meta", "cursor"))?.newest ?? 0;
  }

  private async stopIfNewer(): Promise<void> {
    if (((await this.state.get<string[]>("meta", "newer")) ?? []).length) throw new CleanupStopped("newer-release");
  }

  /** Object IDs of the records that count as roots. `headsOnly`: as if the floor had passed. */
  rootsOf(key: KeyItem, now: number, headsOnly = false): KeyItem["recs"] {
    const recs = key.recs.map((r) => ({ r, s: signedEntry(unhex(r.e), this.crypto) }));
    const age = (c: number) => (c === JUST_NOW ? 0 : now - c);
    return recs.filter(({ r, s }) => {
      const beaten = recs.filter((o) => beats(o.s, s));
      if (!beaten.length) return true; // the highest record there is
      if (headsOnly) return false;
      return age(r.c) < this.floorMs || !beaten.some((o) => age(o.r.c) >= this.floorMs);
    }).map(({ r }) => r);
  }

  /** Every content that a root lists, and the roots' object IDs. Looks again until no head has changed meanwhile. */
  async mark(now: number, headsOnly = false): Promise<{ contents: Set<string>; records: Set<string> }> {
    const contents = new Set<string>();
    const records = new Set<string>();
    const done = new Set<string>();
    for (;;) {
      await this.stopIfNewer();
      let any = false;
      for (const [pk, key] of await this.state.all<KeyItem>("key")) {
        for (const r of this.rootsOf(key, now, headsOnly)) {
          records.add(r.o);
          if (done.has(r.i)) continue;
          done.add(r.i);
          any = true;
          const blob = blobOf(signedEntry(unhex(r.e), this.crypto).entry);
          const c = await this.contentsOf(blob, pk);
          for (const h of [blob, ...c.parts, ...c.files]) contents.add(h);
        }
      }
      if (!any) return { contents, records };
      await this.sync.sync();
    }
  }
  private async contentsOf(blob: string, pk: string): Promise<{ parts: string[]; files: string[] }> {
    if (isConstant(blob)) return { parts: [], files: [] };
    const known = this.marks.get(blob);
    if (known) return known;
    try {
      const dir = await decodeListing(await this.blobs.read(blob), pk === this.root.publicKey ? this.root.encryptionKey : undefined, this.crypto);
      const c = await contentsOf(dir, (h) => this.blobs.read(h));
      this.marks.set(blob, c);
      return c;
    } catch (e) {
      // The connection is no reason to report anything; whatever else it is, stop.
      if (isPortError(e) || (!isS5BlobNotFoundError(e) && this.sync.offline)) throw e;
      throw new CleanupStopped("folder-unreadable", pk);
    }
  }

  /** Delete what is unmarked and old enough. Answers how many objects went. */
  async sweep(budget: Budget): Promise<number> {
    const now = await this.indexerTime();
    const { contents, records } = await this.mark(now);
    const old = (c: number) => c !== JUST_NOW && now - c >= this.floorMs;
    // Decided now, by object: what is uploaded from here on is another object (D8.2).
    const doomed: Array<{ id: string; newer?: string; hash?: string }> = [];
    for (const [id, o] of await this.state.all<ObjectItem>("obj")) {
      if (o.k === "b") {
        if (!old(o.c)) continue;
        if (!contents.has(o.h)) { doomed.push({ id }); continue; }
        const newest = newestCopy(((await this.state.get<BlobItem>("blob", o.h)) ?? []));
        if (newest && newest !== id) doomed.push({ id, newer: newest, hash: o.h });
      } else if (o.k === "r" && old(o.c)) {
        const key = await this.state.get<KeyItem>("key", o.pk);
        if (!key) continue;
        if (!records.has(id)) { doomed.push({ id }); continue; }
        const same = key.recs.filter((r) => r.i === o.e).map((r): [string, number] => [r.o, r.c]);
        const newest = newestCopy(same);
        if (newest && newest !== id) doomed.push({ id, newer: newest });
      }
    }
    let gone = 0;
    for (const d of doomed) {
      if (!(await budget.left())) break;
      if (d.newer !== undefined && !(await this.readable(d.newer, d.hash))) continue;
      if (await this.remove(d.id)) gone++;
    }
    return gone;
  }
  /** A copy may go only after a newer one has just been read from the storage itself (D8.5). */
  async readable(id: string, hash?: string): Promise<boolean> {
    try {
      const bytes = await this.sync.port.read(id);
      return hash === undefined || hex(await this.crypto.hashBlake3(bytes)) === hash;
    } catch (e) {
      if (isPortError(e)) return false;
      throw e;
    }
  }
  /** `false`: it could not be deleted (a legal hold, for example) and stays in the index. */
  async remove(id: string): Promise<boolean> {
    try {
      await this.sync.port.remove(id);
    } catch (e) {
      if (isPortError(e, "gone")) { await this.state.transact((tx) => forget(tx, id)); return false; }
      if (isPortError(e, "held", "forbidden")) return false;
      throw e;
    }
    await this.state.transact((tx) => forget(tx, id));
    return true;
  }

  /** What cleanup will give back once everything deleted so far is old enough: slabs that nothing else uses. */
  async freeable(): Promise<{ bytes: number; from: number }> {
    const now = (await this.state.get<CursorItem>("meta", "cursor"))?.newest ?? 0;
    const { contents, records } = await this.mark(now, true);
    const keep = new Map((await this.state.all<ObjectItem>("obj")).map(([id, o]) => [id, o.k === "b" ? contents.has(o.h) : o.k === "r" ? records.has(id) : true]));
    let bytes = 0;
    for (const s of (await this.slabs()).values()) if (s.objects.every((id) => keep.get(id) === false)) bytes += s.bytes;
    // The delete that was just stored may not be listed yet, so its time is a little later than `now`.
    return { bytes, from: now + this.floorMs + 60_000 };
  }
  /** The slabs of the account, and which objects use them. Not in the summaries, so it is asked for (R2-19). */
  async slabs(): Promise<Map<string, { bytes: number; used: number; objects: string[] }>> {
    const out = new Map<string, { bytes: number; used: number; objects: string[] }>();
    for (const { id, slabs } of await this.sync.port.listAllSlabs()) for (const p of slabs) {
      const s = out.get(p.slab) ?? { bytes: p.slabBytes, used: 0, objects: [] };
      s.used += p.length;
      s.objects.push(id);
      out.set(p.slab, s);
    }
    return out;
  }
}
/** The latest by the indexer's time, the greater ID if two are equal: the same for every device (D8.5). */
export function newestCopy(copies: ReadonlyArray<readonly [string, number]>): string | undefined {
  return [...copies].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))[0]?.[0];
}
