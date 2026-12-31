/**
 * T5.27: random lives of a user with two or three devices, through the whole module. The seed decides
 * everything. What must hold in the end, once all devices are online and quiet:
 *  (a) all show the same tree;
 *  (b) every text a `put` has acknowledged is there, unless a save made on a version that contained it
 *      has replaced or deleted it (after a conflict: only if that tab had read it);
 *  (c) every listed file can be read;
 *  (d) a file that was only moved is in at least one folder of the account at every moment.
 */
import { decodeRecord, blobOf, hex, signedEntry, beats, type SignedEntry } from "../../../src/indexd/records.js";
import { DirV1Serialiser } from "../../../src/fs/dirv1/serialisation.js";
import { entriesOf } from "../../../src/indexd/listing.js";
import { hashOf, text } from "./core.js";
import { fastCrypto } from "./fast-crypto.js";
import { HOUR, MINUTE, Tab, World, type Device } from "./person.js";
import { random } from "./schedules.js";

export interface LifeOptions {
  /** Longest time offline. */
  away: number;
  maintain: boolean;
  steps?: number;
  full?: boolean;
  /** Break the module on purpose, to see that the checks notice. */
  sabotage?: (t: Tab) => void;
  log?: (line: string) => void;
  /** Log every event and every stored record too. */
  debug?: boolean;
}
export interface LifeResult { problems: string[]; saves: number; conflicts: number; superseded: number; refused: number; lost: string[]; hidden: number }

export async function life(seed: number, o: LifeOptions): Promise<LifeResult> {
  const rnd = random(seed);
  const pick = (n: number) => Math.floor(rnd() * n);
  const w = new World();
  w.clock.seed(seed);
  if (o.full) w.user = w.indexer.user("anna", { maxBytes: (8 + pick(6)) * 12 * 1024 * 1024 });
  const problems: string[] = [];
  const names = new Map<string, string>(); // content hash to text
  const acknowledged = new Set<string>();
  const replaced = new Set<string>();
  /** Where each text was put. A moved one can be in two places for a while; it is replaced when all of them are. */
  const places = new Map<string, Set<string>>();
  const putAt = (h: string, at: string) => { places.set(h, (places.get(h) ?? new Set()).add(at)); replaced.delete(h); };
  /** The put was refused, so it is not there (unless it had been put there before). */
  const notAt = (h: string, at: string, wasThere: boolean) => { if (!wasThere) places.get(h)?.delete(at); if (!places.get(h)?.size) replaced.add(h); };
  /**
   * Moved away and back before anything was uploaded: for the account that is no change at all, because
   * versions are compared, not calls (D5.5). So if another device, which had read the text there, has
   * replaced it meanwhile, that counts. `took`: what a device has itself taken away from a place since that
   * folder was last uploaded or renewed; `overwritten`: who has replaced a text at a place.
   */
  const took = new Map<string, Set<string>>();
  const overwritten = new Map<string, Set<string>>();
  const spot = (h: string, at: string) => `${h} ${at}`;
  const noChange = (d: string, h: string, at: string) => !!took.get(d)?.has(spot(h, at)) && [...(overwritten.get(spot(h, at)) ?? [])].some((other) => other !== d);
  const onlyMoved = new Map<string, boolean>();
  let saves = 0, conflicts = 0, superseded = 0, refused = 0, count = 0;
  const say = (d: string, line: string) => o.log?.(`${new Date(w.clock.time).toISOString().slice(5, 19)} ${d}: ${line}`);

  const late = rnd() < 0.5 ? 0 : 1000 * (1 + pick(3));
  w.indexer.feedDelay = () => (late ? pick(late) : 0);
  const loss = rnd() < 0.6 ? 0 : 0.02;
  let quiet = false;
  const visible = new Set<string>();
  /** (d): what the account shows after each record. */
  const inspect = async () => {
    const heads = new Map<string, SignedEntry>();
    const blobs = new Map<string, Uint8Array>();
    for (const ob of w.account.objects.values()) {
      const r = decodeRecord(ob.metadata);
      if (r.kind === "blob") blobs.set(hex(r.hash), ob.data);
      if (r.kind !== "registry") continue;
      const s = signedEntry(r.entry, fastCrypto), pk = hex(s.entry.pk);
      builtOn.set(s.id, hex(r.prev));
      if (!heads.has(pk) || beats(s, heads.get(pk)!)) heads.set(pk, s);
    }
    const now = new Set<string>();
    const at: string[] = [];
    for (const ob of w.account.objects.values()) {
      const r = decodeRecord(ob.metadata);
      if (r.kind !== "registry") continue;
      const s = signedEntry(r.entry, fastCrypto);
      const isHead = heads.get(hex(s.entry.pk))!.id === s.id;
      if (!isHead && looked.has(s.id)) continue;
      const b = blobs.get(blobOf(s.entry));
      if (!b || b[0] === 0x8d) continue;
      looked.add(s.id);
      for await (const [, ref] of entriesOf(DirV1Serialiser.deserialise(b), async (h) => blobs.get(h)!)) {
        if ("link" in ref) continue;
        const h = hex(ref.hash);
        if (!holders.get(h)?.some((e) => e.id === s.id)) holders.set(h, [...(holders.get(h) ?? []), s]);
        if (isHead) { now.add(h); at.push(`${s.entry.revision}:${names.get(h)}`); }
      }
    }
    if (o.debug) say("account", at.join(" "));
    for (const h of visible) if (onlyMoved.get(h) && !now.has(h)) { if (clashed(h, heads)) { hidden++; continue; } problems.push(`(d) "${names.get(h)}" was moved, and for a while it was nowhere`); onlyMoved.set(h, false); }
    for (const h of now) visible.add(h);
  };
  /** A stored version that lists it has lost a clash: the one case in which it may be out of sight until the redo (D5.8). */
  let hidden = 0;
  const holders = new Map<string, SignedEntry[]>();
  const looked = new Set<string>();
  const clashed = (h: string, heads: Map<string, SignedEntry>) => (holders.get(h) ?? []).some((e) => {
    const line = new Set<string>();
    for (let id: string | undefined = heads.get(hex(e.entry.pk))?.id; id && !line.has(id); id = builtOn.get(id)) line.add(id);
    return !line.has(e.id);
  });
  const builtOn = new Map<string, string>();
  const watch = seed % 4 === 0;
  w.indexer.hook = async ({ op, when }) => {
    if (watch && op === "pin" && when === "after") await inspect();
    if (!quiet && op !== "send" && rnd() < loss) throw new Error(`http error (${when})`);
  };

  /** Look into every save: what did it replace, and had it seen that? */
  const instrument = (t: Tab) => {
    const { folders } = (t.s5 as any).inside;
    const saveIn = folders.saveIn;
    folders.saveIn = async function (tx: any, pk: string, path: string, signed: SignedEntry, written: string[]) {
      const content = async (e: SignedEntry | undefined) => {
        const m = new Map<string, string>();
        if (!e || this.tab.unproven.has(pk)) return m;
        for await (const [k, ref] of entriesOf((await this.listing(tx, e, path))!, this.parts(tx))) if (!("link" in ref)) m.set(k, hex(ref.hash));
        return m;
      };
      const before = await content((await this.view(tx, pk)).entry);
      const marks = (await tx.get("marks", pk)) ?? {};
      const result = await saveIn.call(this, tx, pk, path, signed, written);
      const after = await content((await this.view(tx, pk)).entry);
      for (const [k, h] of before) {
        if (after.get(k) === h) continue;
        const unread = after.has(k) && marks[k] !== undefined && !((this.tab.fetched.get(h) ?? -1) > marks[k]);
        if (o.debug) say(t.device.name, `  - ${path}/${k.slice(2)}: ${names.get(h)} replaced by ${names.get(after.get(k) ?? "")}${unread ? `, not read since the conflict at ${marks[k] - 0} (read ${this.tab.fetched.get(h)})` : ""}`);
        if (!unread) tx.after(() => {
          const at = places.get(h);
          const place = spot(h, `${path}/${k.slice(2)}`);
          took.set(t.device.name, (took.get(t.device.name) ?? new Set()).add(place));
          overwritten.set(place, (overwritten.get(place) ?? new Set()).add(t.device.name));
          at?.delete(`${path}/${k.slice(2)}`);
          if (!at?.size) replaced.add(h);
          if (!moving.has(h)) onlyMoved.set(h, false);
        });
      }
      return result;
    };
    o.sabotage?.(t);
  };
  const moving = new Set<string>();

  const folders = ["home", "home/a", "home/b", "home/a/x"];
  const path = () => `${folders[pick(folders.length)]}/${"pqrs"[pick(4)]}.txt`;
  const devices: Array<{ d: Device; tabs: Tab[] }> = [];
  const openOn = async (x: { d: Device; tabs: Tab[] }) => {
    const env = x.d.surroundings.env();
    const { connectWith } = await import("../../../src/indexd/connect.js");
    const { APP, SEED } = await import("./person.js");
    const r = await connectWith({ seedPhrase: SEED, app: APP, storage: x.d.storage }, { env, crypto: fastCrypto, connector: async () => x.d.connector() });
    const t = new Tab(x.d, r.status === "connected" ? r.s5 : await r.approved(), env);
    instrument(t);
    t.s5.on("status", (e: any) => {
      if (e.type !== "uploaded" && e.type !== "folders-changed") return;
      const mine = took.get(x.d.name);
      for (const s of mine ?? []) if (e.paths.includes(s.slice(s.indexOf(" ") + 1, s.lastIndexOf("/")))) mine!.delete(s);
    });
    if (o.debug) t.s5.on("status", (e: any) => say(x.d.name, `  * ${e.type} ${e.reason ?? ""} ${e.paths ?? e.path ?? ""} ${e.copyPath ?? ""} ${e.error ? e.error.message + " | " + (e.error.indexerText ?? "") + (e.error.name === "Error" || e.error.name === "TypeError" ? e.error.stack : "") : ""}`));
    x.tabs.push(t);
    return t;
  };
  for (let i = 0; i < 2 + (rnd() < 0.3 ? 1 : 0); i++) {
    const x = { d: w.device(`d${i}`), tabs: [] as Tab[] };
    devices.push(x);
    for (let tries = 0; ; tries++) { try { await w.run(openOn(x)); break; } catch (e) { if (tries > 20) throw e; } }
  }

  const failures = (e: any) => { refused++; if (e instanceof TypeError || e instanceof RangeError || /Internal error/.test(String(e?.message))) problems.push(`unexpected: ${e.stack}`); };
  const live = async (x: { d: Device; tabs: Tab[] }) => {
    const steps = (o.steps ?? 14) + pick(8);
    for (let s = 0; s < steps; s++) {
      const r = rnd();
      await w.clock.sleep(r < 0.6 ? pick(20_000) : r < 0.9 ? pick(20 * MINUTE) : pick(3 * HOUR));
      if (!x.tabs.length) {
        try { await openOn(x); say(x.d.name, "opened"); } catch (e: any) { say(x.d.name, `cannot be opened: ${e.message}`); if (!x.d.surroundings.isOnline) x.d.surroundings.setOnline(true); continue; }
      }
      const t = x.tabs[pick(x.tabs.length)];
      const what = rnd();
      const p = path();
      const put = async (at: string, content: string) => {
        const h = hashOf(text(content));
        names.set(h, content);
        const wasThere = places.get(h)?.has(at) ?? false;
        const nothing = noChange(x.d.name, h, at);
        putAt(h, at);
        try { await t.fs.put(at, content); if (nothing) notAt(h, at, wasThere); acknowledged.add(h); saves++; say(x.d.name, `put ${at} = ${content}`); return true; } catch (e: any) { notAt(h, at, wasThere); say(x.d.name, `put ${at} refused: ${e.message.slice(0, 80)}`); failures(e); return false; }
      };
      try {
        if (what < 0.45) await put(p, `<${x.d.name}.${++count}>`);
        else if (what < 0.55) { const ok = await t.fs.delete(p); say(x.d.name, `delete ${p}: ${ok}`); }
        else if (what < 0.62) {
          const content = await t.fs.get(p);
          const to = path();
          if (typeof content === "string" && to !== p) {
            const h = hashOf(text(content));
            moving.add(h);
            if (!onlyMoved.has(h)) onlyMoved.set(h, true);
            if (await put(to, content)) { const ok = await t.fs.delete(p); say(x.d.name, `moved ${content} ${p} to ${to}: ${ok}`); }
            moving.delete(h);
          }
        }
        else if (what < 0.70) say(x.d.name, `read ${p}: ${await t.fs.get(p)}`);
        else if (what < 0.76) {
          const f = folders[1 + pick(3)];
          // Empty it first, as an app does.
          if (rnd() < 0.6) for (const n of ["p", "q", "r", "s"]) await t.fs.delete(`${f}/${n}.txt`);
          const ok = await t.fs.delete(f); say(x.d.name, `delete folder ${f}: ${ok}`); }
        else if (what < 0.80) await t.fs.createDirectory("home", "ab"[pick(2)]);
        else if (what < 0.84) await t.s5.flush();
        else if (what < 0.90) {
          x.d.surroundings.setOnline(false);
          const away = rnd() < 0.7 ? pick(HOUR) : pick(o.away);
          say(x.d.name, `offline for ${Math.round(away / MINUTE)} min`);
          void w.clock.sleep(away).then(() => { say(x.d.name, "online"); x.d.surroundings.setOnline(true); });
        }
        else if (what < 0.93) { if (x.tabs.length < 2) { await openOn(x); say(x.d.name, "second tab"); } }
        else if (what < 0.96) { x.tabs.splice(x.tabs.indexOf(t), 1); if (x.tabs.length) { await t.s5.close(); } else { t.crash(); say(x.d.name, "crash"); } if (rnd() < 0.3) await w.clock.sleep(pick(o.away)); }
        else if (o.maintain) { const m = await t.s5.maintain({ budgetMs: 10 * MINUTE }); say(x.d.name, `cleanup ${m.deletedObjects} ${m.compactedSlabs} ${m.stopped?.reason ?? ""}`); }
      } catch (e: any) { say(x.d.name, `refused: ${e.message.slice(0, 90)}`); failures(e); }
    }
  };
  /** Now and then all devices store at the same moment: that is how clashes come about. */
  const together = async () => {
    for (let i = 0; i < 3; i++) {
      await w.clock.sleep(pick(2 * HOUR));
      await Promise.all(devices.map(async (x) => {
        const t = x.tabs[0];
        if (!t) return;
        const at = path(), content = `<${x.d.name}.t${i}>`, h = hashOf(text(content));
        names.set(h, content);
        putAt(h, at);
        try { await Promise.race([t.gone, (async () => { await t.fs.put(at, content); acknowledged.add(h); saves++; say(x.d.name, `together: put ${at} = ${content}`); await t.s5.flush(); })()]); } catch (e: any) { say(x.d.name, `together: ${e.message.slice(0, 80)}`); failures(e); }
      }));
    }
  };
  await w.run(Promise.all([...devices.map(live), together()]));

  // Everything comes to rest.
  quiet = true;
  if (o.full) for (const a of w.indexer.accounts.values()) a.user.maxBytes = 50e9;
  for (const x of devices) { x.d.surroundings.setOnline(true); if (!x.tabs.length) await w.run(openOn(x)); }
  for (let round = 0; round < 4; round++) {
    for (const x of devices) for (const t of x.tabs) { try { await w.run(t.s5.flush()); } catch (e: any) { say(x.d.name, `flush: ${e.message}`); if (!e.code) problems.push(`flush: ${e.stack}`); } }
    await w.pass(11 * MINUTE);
  }
  const trees: string[] = [];
  const contents = new Set<string>();
  for (const x of devices) for (const t of x.tabs) {
    try {
      const tree = await t.tree();
      trees.push(JSON.stringify(Object.entries(tree).sort(([a], [b]) => (a < b ? -1 : 1))));
      if (x === devices[0]) for (const v of Object.values(tree)) if (v !== null) contents.add(v);
    } catch (e: any) { problems.push(`(c) ${x.d.name}: ${e.path ?? ""} ${e.message.slice(0, 100)}`); }
    conflicts += t.of("conflict").length;
    superseded += t.of("write-superseded").length;
    const s = t.s5.status();
    if (s.waiting.folders) problems.push(`${x.d.name}: still waiting: ${JSON.stringify(s)}`);
  }
  if (new Set(trees).size > 1) problems.push(`(a) different trees:\n${trees.join("\n")}`);
  const lost: string[] = [];
  for (const h of acknowledged) if (!replaced.has(h) && !contents.has(names.get(h)!)) lost.push(names.get(h)!);
  for (const x of devices) for (const t of x.tabs) await w.run(t.s5.close());
  return { problems, saves, conflicts, superseded, refused, lost, hidden };
}

/** What a seed plays: short and long absences, with and without cleanup, some in a nearly full account. */
export const settings = (seed: number): LifeOptions => ({ away: seed % 3 === 0 ? 14 * 24 * HOUR : 20 * HOUR, maintain: seed % 2 === 0, full: seed % 5 === 0 });
export async function lifeOf(seed: number, more: Partial<LifeOptions> = {}): Promise<string[]> {
  const r = await life(seed, { ...settings(seed), ...more });
  return [...r.problems, ...r.lost.map((t) => `(b) ${t} was acknowledged, and it is nowhere`)];
}
