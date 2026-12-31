/**
 * T4.9: random schedules at the registry layer. Two or three devices change two folders at random
 * times, with lost replies and a feed that is late and out of order. The seed decides everything.
 */
import { encodeBlobRecord, encodeRegistryRecord, hex, NO_ENTRY, unhex } from "../../../src/indexd/records.js";
import { headOf, type KeyItem } from "../../../src/indexd/index-store.js";
import { isRevisionConflict, revisionConflict } from "../../../src/indexd/registry.js";
import { decodeRecord, signedEntry, beats, type SignedEntry } from "../../../src/indexd/records.js";
import { isPortError } from "../../../src/indexd/errors.js";
import { SMALL_PROFILE } from "../../../src/indexd/assumed.js";
import { isS5BlobUnavailableError } from "../../../src/identity/errors.js";
import { world } from "./core.js";
import { fastCrypto } from "./fast-crypto.js";
import { pkOf, Writer, type Prepared } from "./writer.js";

export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Deliberately wrong ways to store, kept as reference: the invariants must catch them. */
export type Wrong = "check by number" | "pointer in place";

async function storeWrongly(d: Writer, p: Prepared, how: Wrong): Promise<void> {
  await d.d.sync.sync();
  for (const e of p.group.entries) {
    const head = await d.head(p.folders.size ? [...p.folders].find(([, f]) => f.entry === e.entry)![0] : 0);
    if (head && head.entry.revision >= e.entry.entry.revision) throw revisionConflict();
  }
  const items = [];
  for (const b of p.group.blobs) items.push({ data: await b.bytes!(), metadata: encodeBlobRecord(unhex(b.hash), b.size) });
  for (const e of p.group.entries) items.push({ data: e.entry.bytes, metadata: encodeRegistryRecord(e.entry.bytes, e.base ? unhex(e.base.id) : NO_ENTRY) });
  const sent = await d.d.port.send(items, SMALL_PROFILE, 60_000);
  await d.w.clock.sleep(3000);
  for (const o of sent.slice(0, p.group.blobs.length)) await d.d.port.pin(o);
  for (const [i, e] of p.group.entries.entries()) {
    await d.d.port.pin(sent[p.group.blobs.length + i]);
    if (how === "pointer in place") for (const r of ((await d.d.state.get<KeyItem>("key", hex(e.entry.entry.pk)))?.recs ?? [])) await d.d.port.remove(r.o).catch(() => {});
  }
}

export interface Findings { problems: string[]; stored: number; refused: number; clashes: number }

export async function play(seed: number, wrong?: Wrong): Promise<Findings> {
  const rnd = random(seed);
  const pick = (n: number) => Math.floor(rnd() * n);
  const w = world();
  const keys = [1, 2];
  const late = rnd() < 0.5 ? 0 : 1 + pick(3); // seconds the feed may be late (below settleMs)
  w.indexer.feedDelay = () => (late ? pick(late * 1000) : 0);
  const loss = rnd() < 0.5 ? 0 : 0.03;
  w.indexer.hook = ({ op, when }) => { if ((op === "pin" || op === "list") && rnd() < loss) throw new Error(`http error (${when})`); };
  const problems: string[] = [];
  const devices = await Promise.all(Array.from({ length: 2 + pick(2) }, (_, i) => Writer.open(w, `d${i}`)));
  const pks = new Map(await Promise.all(keys.map(async (k) => [k, await pkOf(k)] as const)));
  const prev = new Map<string, string | undefined>(); // what each stored entry was built on
  const counted = new Set<string>();
  const everStored = new Map<string, SignedEntry[]>();
  let stored = 0, refused = 0;

  /** The head as the feed shows it at this moment. */
  const listedHead = (key: number): SignedEntry | undefined => {
    let best: SignedEntry | undefined;
    const a = w.indexer.only();
    for (const o of a.objects.values()) {
      const line = a.feed.get(o.id)!;
      if (line.deleted || line.due > w.clock.time) continue;
      const r = decodeRecord(o.metadata);
      if (r.kind !== "registry") continue;
      const s = signedEntry(r.entry, fastCrypto);
      if (hex(s.entry.pk) === pks.get(key) && (!best || beats(s, best))) best = s;
    }
    return best;
  };
  const seen = new Map<string, number>();
  const look = async (d: Writer) => {
    for (const k of keys) {
      const item = await d.d.state.get<KeyItem>("key", pks.get(k)!);
      const head = wrong === "pointer in place" ? item?.recs.at(-1) && signedEntry(unhex(item.recs.at(-1)!.e), fastCrypto) : headOf(item, fastCrypto)?.signed;
      const id = `${d.d.name} ${k}`;
      const revision = head?.entry.revision ?? 0;
      if (revision < (seen.get(id) ?? 0)) problems.push(`(b) ${id}: head went from ${seen.get(id)} to ${revision}`);
      seen.set(id, Math.max(revision, seen.get(id) ?? 0));
    }
  };

  const live = async (d: Writer, i: number) => {
    const steps = 3 + pick(4);
    for (let s = 0; s < steps; s++) {
      await w.clock.sleep(pick(12_000));
      try {
        if (rnd() < 0.3) { await d.sync(); await look(d); continue; }
        if (rnd() < 0.8) { await d.sync(); await look(d); }
        const which = rnd() < 0.3 ? keys : [keys[pick(keys.length)]];
        const p = await d.prepare(which.map((key) => ({ key, add: { [`${i}.${s}`]: `${seed}.${i}.${s}` }, count: 1 + pick(10) })));
        for (const f of p.folders.values()) prev.set(f.entry.id, f.base?.id);
        // The changes wait a while before they are uploaded.
        if (rnd() < 0.5) await w.clock.sleep(pick(20_000));
        const check = async (second: boolean) => {
          if (!second) return;
          for (const [k, f] of p.folders) {
            const now = listedHead(k);
            if (now && now.id !== f.base?.id && now.id !== f.entry.id && !(f.base && beats(f.base, now))) problems.push(`(e) key ${k}: the version listed at the second check is not the base`);
          }
        };
        const before = new Map(await Promise.all([...p.folders].map(async ([k]) => [k, listedHead(k)] as const)));
        try {
          if (wrong) await storeWrongly(d, p, wrong); else await d.store(p, { check });
        } finally {
          const a = w.indexer.only();
          for (const [k, f] of p.folders) for (const o of a.objects.values()) {
            const r = decodeRecord(o.metadata);
            if (r.kind !== "registry" || counted.has(f.entry.id) || signedEntry(r.entry, fastCrypto).id !== f.entry.id) continue;
            counted.add(f.entry.id);
            everStored.set(pks.get(k)!, [...(everStored.get(pks.get(k)!) ?? []), f.entry]);
            stored++;
            // What everybody could see when this began must be in the line of what was stored, unless it
            // had lost a clash against the base already.
            const visible = before.get(k);
            if (visible && !line(f.entry.id).has(visible.id) && !(f.base && beats(f.base, visible))) problems.push(`(e) key ${k}: a visible version is not in the line of ${f.entry.entry.revision}`);
          }
        }
      } catch (e) {
        if (isRevisionConflict(e)) refused++;
        else if (!isPortError(e) && !isS5BlobUnavailableError(e)) throw e;
      }
    }
  };
  const line = (id: string | undefined) => { const all = new Set<string>(); for (; id && !all.has(id); id = prev.get(id)) all.add(id); return all; };

  await w.run(Promise.all(devices.map(live)));
  w.indexer.hook = undefined;
  for (let i = 0; i < 2; i++) { await w.clock.advance(10_000); for (const d of devices) { await w.run(d.sync()); await look(d); } }

  for (const k of keys) {
    const heads = await Promise.all(devices.map((d) => d.head(k)));
    if (new Set(heads.map((h) => h?.id)).size !== 1) problems.push(`(a) key ${k}: devices disagree`);
    const head = heads[0];
    const ancestors = line(head?.id);
    for (const e of everStored.get(pks.get(k)!) ?? []) {
      if (e.id !== head?.id && !beats(head!, e)) problems.push(`(c) key ${k}: a stored version is higher than the head`);
    }
    if (wrong) continue;
    for (const d of devices) for (const e of d.own.get(pks.get(k)!) ?? []) {
      const told = d.superseded.some((x) => x.mine === e.id);
      if (told === ancestors.has(e.id)) problems.push(`(d) key ${k}, ${d.d.name}: revision ${e.entry.revision} ${told ? "reported as lost, but it is in the line of the head" : "lost, and nobody was told"}`);
    }
  }
  return { problems, stored, refused, clashes: devices.reduce((n, d) => n + d.superseded.length, 0) };
}
