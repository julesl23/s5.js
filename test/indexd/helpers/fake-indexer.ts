/**
 * An indexer in memory, behind `SiaConnector`/`SiaPort`. It does what the source of indexd
 * (`f441bab`) and of the Sia SDK (`aa48f77`) does, including the awkward parts:
 *
 * - quota per slab on data shards, freed with the last object of a slab (N1, N4);
 * - `pin` overwrites without any check and brings a deleted object back (N2);
 * - of several deletes exactly one succeeds (N3), an object under a legal hold answers 451;
 * - the feed: one line per object, published at whole seconds, later than the change; an object whose
 *   line waits for its new place is MISSING from the listing (N5). Delete lines stay (D5.6);
 * - storage full, app limit, withdrawn approval (refused at once, deleted by a job every 10 minutes,
 *   registering meanwhile answers success and helps nothing), wrong clocks.
 *
 * Failures are made as TEXT, as the SDK gives them, and go through `classifyFailure`. The contract
 * suite checks all this, and checks the live service against the same assertions (T1.5, T7.1).
 */
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";
import { classifyFailure } from "../../../src/indexd/errors.js";
import type { ApprovalRequest, FeedCursor, FeedEvent, PortAccount, SentObject, SiaConnector, SiaPort, SlabPart, Upload } from "../../../src/indexd/port.js";
import type { Profile } from "../../../src/indexd/assumed.js";
import type { TestSurroundings, VirtualClock } from "./virtual-clock.js";

export const MiB = 1024 * 1024;
const MINUTE = 60_000;
const text = (s: string) => new TextEncoder().encode(s);
const h = (...parts: Uint8Array[]) => { const x = blake3.create(); for (const p of parts) x.update(p); return x.digest(); };

export interface FakeSlab { id: string; bytes: number }
export interface FakeObject { id: string; data: Uint8Array; metadata: Uint8Array; parts: Array<{ slab: FakeSlab; length: number }>; createdAt: number }
/** `at`: published there. Without it the line waits, and is published at `due`. */
export interface Line { deleted: boolean; at?: number; due: number }
export interface Account {
  user: FakeUser;
  appId: string;
  objects: Map<string, FakeObject>;
  feed: Map<string, Line>;
  slabs: Map<string, FakeSlab & { pinnedAt: number }>;
  /** Refused since then; deleted by the next run of the job. */
  removedAt?: number;
}
export interface FakeUser { name: string; secret: Uint8Array; maxApps: number; maxBytes: number; appMaxBytes: number }

export type Op = "list" | "listSlabs" | "exists" | "read" | "send" | "pin" | "remove" | "prune" | "account";
export interface Call { actor: string; op: Op; when: "before" | "after"; id?: string; bytes?: number }

export class FakeIndexer {
  readonly accounts = new Map<string, Account>();
  readonly held = new Set<string>();
  /** Called around every request. May wait, throw (before: the request never arrives; after: its reply is lost), or never return. */
  /** What an open connection hears once its app was removed (measured 2026-12-31; the source of indexd suggested "unknown account"). */
  refusal = "401 Unauthorized: account not found";
  hook?: (call: Call) => void | Promise<void>;
  /** How long after a change its feed line is published, on top of "the next whole second". */
  feedDelay: () => number = () => 0;
  /** Bytes per ms of the connections; 0: no time passes. */
  uplink = 0;
  sends: Array<{ actor: string; bytes: number; slabs: number; sent: number; at: number; items: number }> = [];
  requests = 0;
  private slabCount = 0;
  private lastPlace = 0;

  constructor(readonly clock: VirtualClock) {}

  user(name: string, opts: Partial<FakeUser> = {}): FakeUser {
    return { name, secret: h(text(`secret of ${name}`)), maxApps: 3, maxBytes: 50e9, appMaxBytes: Infinity, ...opts };
  }

  /** The job that deletes removed accounts runs every 10 minutes. */
  private job(): void {
    for (const [key, a] of this.accounts) {
      if (a.removedAt !== undefined && Math.floor(this.clock.time / (10 * MINUTE)) > Math.floor(a.removedAt / (10 * MINUTE))) this.accounts.delete(key);
    }
  }
  private publish(a: Account): void {
    for (const line of a.feed.values()) if (line.at === undefined && line.due <= this.clock.time) line.at = line.due;
  }
  private changed(a: Account, id: string, deleted: boolean): void {
    // Strictly after everything that has a place already: the next whole second, or later.
    const due = (Math.floor(this.clock.time / 1000) + 1) * 1000 + Math.ceil(this.feedDelay() / 1000) * 1000;
    a.feed.set(id, { deleted, due });
  }
  /** Slab repair: the lines of all live objects in the slabs of `id` wait for a new place. */
  repair(appKey: string, id?: string): void {
    const a = this.accounts.get(appKey)!;
    const slabs = id === undefined ? undefined : new Set(a.objects.get(id)!.parts.map((p) => p.slab.id));
    for (const o of a.objects.values()) if (!slabs || o.parts.some((p) => slabs.has(p.slab.id))) this.changed(a, o.id, false);
  }
  /** The user removes the app in the web page. */
  withdraw(user: FakeUser, appId: string): void {
    for (const a of this.accounts.values()) if (a.user.name === user.name && a.appId === appId && a.removedAt === undefined) a.removedAt = this.clock.time;
  }
  used(a: Account): number { let n = 0; for (const s of a.slabs.values()) n += s.bytes; return n; }
  private userUsed(u: FakeUser): number { let n = 0; for (const a of this.accounts.values()) if (a.user.name === u.name) n += this.used(a); return n; }
  only(): Account { if (this.accounts.size !== 1) throw new Error(`${this.accounts.size} accounts`); return [...this.accounts.values()][0]; }

  private pinSlab(a: Account, slab: FakeSlab): void {
    if (a.slabs.has(slab.id)) return;
    if (this.used(a) + slab.bytes > a.user.appMaxBytes) throw new Error("upload error: api error: indexd responded with an error: 403 Forbidden: app storage limit exceeded");
    if (this.userUsed(a.user) + slab.bytes > a.user.maxBytes) throw new Error("upload error: api error: indexd responded with an error: 403 Forbidden: account storage limit exceeded");
    a.slabs.set(slab.id, { ...slab, pinnedAt: this.clock.time });
  }
  private releaseUnused(a: Account, candidates: Iterable<string>): void {
    const used = new Set<string>();
    for (const o of a.objects.values()) for (const p of o.parts) used.add(p.slab.id);
    for (const s of [...candidates]) if (!used.has(s)) a.slabs.delete(s);
  }

  /** How a device reaches this indexer. `answer` is the user in the web page. */
  connector(opts: { actor: string; appId: string; user: () => FakeUser; surroundings?: TestSurroundings; answer?: () => "approve" | "reject" | "wait" }): SiaConnector {
    const { actor, appId } = opts;
    const online = () => { if (opts.surroundings && !opts.surroundings.isOnline) throw new Error("app client error: http error: error sending request"); };
    const clockOk = () => { if ((opts.surroundings?.clockSkew ?? 0) < -MINUTE) throw new Error('app client error: indexd responded with an error: 401 Unauthorized: invalid signature for "GET" host "sia.storage"'); };
    const ask = async <T>(work: () => T | Promise<T>): Promise<T> => { try { return await work(); } catch (e) { throw classifyFailure(e); } };
    return {
      checkPhrase: (p) => { if (p.trim().split(/\s+/).length !== 12) throw new Error("mnemonic error"); },
      connect: (appKey) => ask(() => {
        this.requests++; this.job(); online();
        if ((opts.surroundings?.clockSkew ?? 0) < -MINUTE) return undefined;
        const a = this.accounts.get(bytesToHex(appKey));
        return a && a.removedAt === undefined ? this.port(bytesToHex(appKey), actor, opts.surroundings) : undefined;
      }),
      requestApproval: (): Promise<ApprovalRequest> => ask(() => {
        this.requests++; online(); clockOk();
        const until = this.clock.time + 10 * MINUTE;
        return {
          url: `https://sia.storage/connect/${actor}`,
          approved: () => ask(async () => {
            for (;;) {
              if (this.clock.time >= until) throw new Error("request expired");
              const answer = opts.answer?.() ?? "approve";
              if (answer === "reject") throw new Error("client error: user rejected connection request");
              if (answer === "approve") break;
              await this.clock.sleep(5000);
            }
            const user = opts.user();
            return {
              register: (phrase: string) => ask(() => {
                this.job(); online();
                const appKey = h(text(phrase), user.secret, text(appId));
                const key = bytesToHex(appKey);
                if (!this.accounts.has(key)) {
                  const apps = [...this.accounts.values()].filter((a) => a.user.name === user.name).length;
                  if (apps >= user.maxApps) throw new Error("client error: indexd responded with an error: 403 Forbidden: key has no remaining uses");
                  this.accounts.set(key, { user, appId, objects: new Map(), feed: new Map(), slabs: new Map() });
                }
                // The data of an earlier approval is still being deleted (measured 2026-12-31).
                if (this.accounts.get(key)!.removedAt !== undefined) throw new Error("client error: indexd responded with an error: 401 Unauthorized: unknown account");
                return { port: this.port(key, actor, opts.surroundings), appKey };
              }),
            };
          }),
        };
      }),
    };
  }

  port(key: string, actor = "test", surroundings?: TestSurroundings): SiaPort {
    const call = async <T>(op: Op, info: { id?: string; bytes?: number }, work: (a: Account) => T | Promise<T>): Promise<T> => {
      try {
        this.requests++;
        if (surroundings && !surroundings.isOnline) throw new Error("app client error: http error: error sending request");
        await this.hook?.({ actor, op, when: "before", ...info });
        if (surroundings && !surroundings.isOnline) throw new Error("app client error: http error: error sending request");
        if ((surroundings?.clockSkew ?? 0) < -MINUTE) throw new Error('app client error: indexd responded with an error: 401 Unauthorized: invalid signature for "GET" host "sia.storage"');
        this.job();
        const a = this.accounts.get(key);
        if (!a || a.removedAt !== undefined) throw new Error(`app client error: indexd responded with an error: ${this.refusal}`);
        this.publish(a);
        const r = await work(a);
        await this.hook?.({ actor, op, when: "after", ...info });
        return r;
      } catch (e) { throw classifyFailure(e); }
    };
    const page = (a: Account, after: FeedCursor | undefined, limit: number) =>
      [...a.feed].filter(([id, l]) => l.at !== undefined && l.at <= this.clock.time && (!after || l.at > after.at || (l.at === after.at && id > after.id)))
        .map(([id, l]) => ({ id, at: l.at!, deleted: l.deleted }))
        .sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1)).slice(0, limit);
    const objects = new WeakMap<SentObject, FakeObject>();
    return {
      list: (after, limit) => call("list", {}, (a) => page(a, after, limit).map((e): FeedEvent => {
        const o = a.objects.get(e.id);
        return e.deleted || !o ? { ...e, deleted: true } : { ...e, object: { size: o.data.length, metadata: o.metadata.slice(), createdAt: o.createdAt } };
      })),
      listSlabs: (after, limit) => call("listSlabs", {}, (a) => page(a, after, limit).map((e): FeedCursor & { slabs?: SlabPart[] } => {
        const o = a.objects.get(e.id);
        return { id: e.id, at: e.at, ...(o && !e.deleted ? { slabs: o.parts.map((p) => ({ slab: p.slab.id, length: p.length, slabBytes: p.slab.bytes })) } : {}) };
      })),
      exists: (id) => call("exists", { id }, (a) => a.objects.has(id)),
      read: (id) => call("read", { id }, (a) => {
        const o = a.objects.get(id);
        if (!o) throw new Error("app client error: indexd responded with an error: 404 Not Found: object not found");
        return o.data.slice();
      }),
      send: (items: Upload[], profile: Profile, signal?: AbortSignal) => {
        const bytes = items.reduce((n, i) => n + i.data.length, 0);
        return call("send", { bytes }, async (a) => {
          if ((surroundings?.clockSkew ?? 0) > 5 * MINUTE) throw new Error("upload error: api error: indexd responded with an error: 400 Bad Request: invalid slab pin params: slab 0: sector 0 invalid: slab upload time is in the future (max 5m0s ahead)");
          if (items.some((i) => i.data.length === 0)) throw new Error("upload error: an object needs at least one slab");
          const size = profile.data * 4 * MiB;
          const slabs: FakeSlab[] = [];
          const made = items.map((item) => {
            const parts: FakeObject["parts"] = [];
            for (let left = item.data.length; left > 0; ) {
              const filled = this.fill.get(slabs.at(-1)!) ?? size;
              if (slabs.length === 0 || filled >= size) { const s = { id: `slab-${++this.slabCount}`, bytes: size }; slabs.push(s); this.fill.set(s, 0); }
              const slab = slabs.at(-1)!;
              const n = Math.min(left, size - this.fill.get(slab)!);
              this.fill.set(slab, this.fill.get(slab)! + n);
              parts.push({ slab, length: n });
              left -= n;
            }
            return { item, parts };
          });
          const sent = slabs.length * (profile.data + profile.parity) * 4 * MiB;
          this.sends.push({ actor, bytes, slabs: slabs.length, sent, at: this.clock.time, items: items.length });
          if (this.uplink > 0) {
            await this.clock.sleep(sent / this.uplink);
            if (signal?.aborted) throw new Error("upload error: upload cancelled");
            if (surroundings && !surroundings.isOnline) throw new Error("upload error: not enough shards: 0/12");
          }
          for (const s of slabs) this.pinSlab(a, s);
          return made.map(({ item, parts }): SentObject => {
            const id = bytesToHex(h(text(parts.map((p) => `${p.slab.id}:${p.length}`).join()), h(item.data), text(String(this.clock.random()))));
            const handle = { id, size: item.data.length };
            objects.set(handle, { id, data: item.data.slice(), metadata: item.metadata.slice(), parts, createdAt: 0 });
            return handle;
          });
        });
      },
      pin: (handle) => call("pin", { id: handle.id }, (a) => {
        const o = objects.get(handle)!;
        if (o.metadata.length + 40 > 1024) throw new Error("app error: Client(Api(400, \"object metadata size limit (1024) exceeded\"))");
        for (const p of o.parts) this.pinSlab(a, p.slab); // the SDK pins the slabs again if they are gone (R6-12)
        a.objects.set(o.id, { ...o, createdAt: a.objects.get(o.id)?.createdAt ?? this.clock.time });
        this.changed(a, o.id, false);
      }),
      touch: (id) => call("pin", { id }, (a) => {
        if (!a.objects.has(id)) throw new Error("app client error: indexd responded with an error: 404 Not Found: object not found");
        this.changed(a, id, false);
      }),
      remove: (id) => call("remove", { id }, (a) => {
        const o = a.objects.get(id);
        if (!o) throw new Error("app client error: indexd responded with an error: 404 Not Found: object not found");
        if (this.held.has(id)) throw new Error("app client error: indexd responded with an error: 451 Unavailable For Legal Reasons: object is held");
        a.objects.delete(id);
        this.changed(a, id, true);
        this.releaseUnused(a, o.parts.map((p) => p.slab.id));
      }),
      prune: (before) => call("prune", {}, (a) => this.releaseUnused(a, [...a.slabs.values()].filter((s) => s.pinnedAt < (before ?? this.clock.time - 72 * 60 * MINUTE)).map((s) => s.id))),
      account: () => call("account", {}, (a): PortAccount => {
        const maxBytes = Math.min(a.user.maxBytes, a.user.appMaxBytes), usedBytes = this.used(a);
        return { maxBytes, usedBytes, remainingBytes: Math.max(0, Math.min(a.user.maxBytes - this.userUsed(a.user), a.user.appMaxBytes - usedBytes)) };
      }),
    };
  }
  private readonly fill = new Map<FakeSlab, number>();

  /** Test access: a port on a fresh account, without any approval. */
  open(actor = "test", user = this.user("u"), appKey = "aa".repeat(32)): SiaPort {
    if (!this.accounts.has(appKey)) this.accounts.set(appKey, { user, appId: "app", objects: new Map(), feed: new Map(), slabs: new Map() });
    return this.port(appKey, actor);
  }
}
