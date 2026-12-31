/**
 * Slabs of which little is still used are merged (D8.4): space comes back only in whole slabs.
 * Copy, wait until every copy is LISTED, read each copy, and only then delete its original.
 */
import { SMALL_PROFILE, slabBytes } from "./assumed.js";
import type { Blobs } from "./blobs.js";
import { sleep, type Env } from "./env.js";
import { isPortError } from "./errors.js";
import type { Budget, Collector } from "./gc.js";
import { applyEvent, type KeyItem, type ObjectItem, type PreparedEvent } from "./index-store.js";
import type { Upload } from "./port.js";
import { encodeBlobRecord, encodeRegistryRecord, hex, unhex } from "./records.js";
import { JUST_NOW } from "./registry.js";
import type { CryptoImplementation } from "../api/crypto.js";

/** A slab of which less than this is used is worth merging. */
const THRESHOLD = 0.25;
/** The automatic run merges only what gives back at least as much as this many small slabs into one: a compaction sends a slab itself. */
export const AUTO_LEAST = 5;
const LISTED_WITHIN_MS = 60_000;

/** Answers how many slabs were emptied. `least`: do nothing if it gains less than merging this many small slabs would. */
export async function compact(blobs: Blobs, collector: Collector, crypto: CryptoImplementation, env: Env, least: number, budget: Budget): Promise<number> {
  const { state, sync } = blobs;
  let emptied = 0;
  for (;;) {
    if (!(await budget.left())) return emptied;
    const now = await collector.indexerTime();
    const { contents, records } = await collector.mark(now);
    const objects = new Map(await state.all<ObjectItem>("obj"));
    // A copy of a record is a new object, so it would look as if it had replaced the older version just now, and
    // that one's 24 hours would start again. So a record moves only when it is the only version left.
    const only = new Map((await state.all<KeyItem>("key")).map(([pk, k]) => [pk, k.recs.every((r) => r.i === k.recs[0].i)]));
    const slabs = await collector.slabs();
    const capacity = slabBytes(SMALL_PROFILE);
    const good = [...slabs].filter(([, s]) => s.used < THRESHOLD * s.bytes && s.objects.every((id) => {
      const o = objects.get(id);
      return o && (o.k === "b" ? contents.has(o.h) : o.k === "r" && records.has(id) && only.get(o.pk)) && o.c !== JUST_NOW && now - o.c >= collector.floorMs;
    })).sort((a, b) => a[1].used - b[1].used);
    // Only objects that lie wholly in the chosen slabs can be moved with a gain.
    const slabsOf = new Map<string, string[]>();
    for (const [name, s] of slabs) for (const id of s.objects) slabsOf.set(id, [...(slabsOf.get(id) ?? []), name]);
    const chosen: string[] = [];
    let bytes = 0;
    for (const [name, s] of good) {
      if (bytes + s.used > capacity) break;
      if (s.objects.some((id) => slabsOf.get(id)!.length > 1)) continue;
      chosen.push(name);
      bytes += s.used;
    }
    // Counted in space, not in slabs: one large slab that is nearly empty is worth moving into a small one.
    const gained = chosen.reduce((n, name) => n + slabs.get(name)!.bytes, 0) - capacity;
    if (gained < Math.max(1, least - 1) * capacity) return emptied;
    if ((await sync.port.account()).remainingBytes < capacity) return emptied;

    const originals = [...new Set(chosen.flatMap((n) => slabs.get(n)!.objects))];
    const items: Array<Upload & { from: string; item: ObjectItem; record?: KeyItem["recs"][number] }> = [];
    for (const id of originals) {
      const item = objects.get(id)!;
      let data: Uint8Array;
      try { data = await sync.port.read(id); } catch (e) {
        if (isPortError(e, "gone", "held")) return emptied; // another device is at it, or it must not be touched
        throw e;
      }
      if (item.k === "b") {
        if (hex(await crypto.hashBlake3(data)) !== item.h) return emptied;
        items.push({ from: id, item, data, metadata: encodeBlobRecord(unhex(item.h), item.s) });
      } else if (item.k === "r") {
        const record = (await state.get<KeyItem>("key", item.pk))?.recs.find((r) => r.o === id);
        if (!record) return emptied;
        items.push({ from: id, item, record, data: unhex(record.e), metadata: encodeRegistryRecord(unhex(record.e), unhex(record.p)) });
      }
    }
    const sent = await sync.port.send(items, SMALL_PROFILE, 10 * 60_000);
    for (const o of sent) await sync.port.pin(o);
    await state.transact(async (tx) => {
      for (const [i, o] of sent.entries()) {
        const { item, record } = items[i];
        const e: PreparedEvent = { id: o.id, deleted: false, item: { ...item, c: JUST_NOW }, ...(record ? { record: { ...record, o: o.id, c: JUST_NOW } } : {}) };
        await applyEvent(tx, e, crypto);
      }
    });
    // The feed line of a copy replaces our own note of when it was made.
    const until = env.monotonic() + LISTED_WITHIN_MS;
    const listed = async () => { for (const o of sent) { const i = await state.get<ObjectItem>("obj", o.id); if (!i || i.c === JUST_NOW) return false; } return true; };
    for (;;) {
      await sync.sync();
      if (await listed()) break;
      if (env.monotonic() > until) return emptied; // the originals stay; the extra copies go with a later cleanup
      await sleep(env, 1000, undefined, "write");
    }
    let all = true;
    for (const [i, o] of sent.entries()) {
      const { from, item } = items[i];
      if (!(await collector.readable(o.id, item.k === "b" ? item.h : undefined)) || !(await collector.remove(from))) all = false;
    }
    if (!all) return emptied;
    emptied += chosen.length;
  }
}
