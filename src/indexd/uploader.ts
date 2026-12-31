/**
 * Uploads behind the saves (D5.6 to D5.9): when they start, what they do, and what the app is told.
 * One tab at a time uploads, for all tabs of the device; the state they share is in the device's
 * storage, and a message to the other tabs says that it has changed.
 */
import type { CryptoImplementation } from "../api/crypto.js";
import { S5DirectoryLoadError, isS5DirectoryLoadError } from "../fs/errors.js";
import { isS5BlobNotFoundError, isS5BlobUnavailableError } from "../identity/errors.js";
import { awaitWithSignal } from "../util/abort.js";
import { GROUP_MAX_SEND_MS, MiB, SEND_LARGE_MS, SMALL_PROFILE, UPLOAD_ON_LEAVE, profileFor, sentBytes, slabBytes, slabsFor } from "./assumed.js";
import type { AccountCheck } from "./account-check.js";
import type { Blobs, Totals } from "./blobs.js";
import { sleep, type Channel, type Env } from "./env.js";
import {
  PortError, S5IndexdAccountEmptiedError, S5IndexdClosedError, S5IndexdStorageFullError, S5IndexdUpdateRequiredError, S5IndexdWriteConflictError, S5IndexerUnavailableError,
  S5IndexdApprovalError, S5IndexdEnvironmentError, S5IndexdLocalStorageError,
  isPortError, isS5IndexdAccountEmptiedError, isS5IndexdClosedError, isS5IndexdLocalStorageError, isS5IndexdStorageFullError, isS5IndexdUpdateRequiredError, isS5IndexdWriteConflictError, publicError,
  type FreeingSpace,
} from "./errors.js";
import { isWaiting, type FolderNews, type Folders, type FolderState, type StoredConflict, type Tab } from "./folders.js";
import type { CursorItem, Sync } from "./sync.js";
import type { LocalState } from "./local-store.js";
import type { SentObject } from "./port.js";
import { survey } from "./recover.js";
import { plan, releaseUpload, type Plan } from "./planner.js";
import { blobOf, encodeBlobRecord, hex, signedEntry, unhex } from "./records.js";
import { TooSlowError, groupLimit, isRevisionConflict, revisionConflict, stopwatch, storeGroup, type StoredGroup } from "./registry.js";
import type { Blocked, BlockedReason, Events, IndexdEvent, IndexdStatus } from "./status.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FIRST_AFTER_MS = MINUTE;
/** Nothing has changed for this long: the user has stopped, and the changes go up (OD25). */
const QUIET_MS = 15_000;
/** So many uploads may go ahead of the regular time; one comes back every `everyMs`. The last ones are kept for leaving the app. */
const EARLY = 6;
const EARLY_KEPT = 2;
/** A full default slab of new files goes at once. */
const NEW_FILES_BYTES = 40 * MiB;
const RETRY_MS = [1, 2, 4, 8, 15].map((m) => m * MINUTE);
/** Looks after an upload (D5.8). */
const LOOKS_MS = [30_000, 10 * MINUTE];
/** A large file that was sent ahead and pinned is used again for this long. */
const AHEAD_REUSE_MS = HOUR;
export const RESERVE_BYTES = 2 * slabBytes(SMALL_PROFILE);

/** Shared by the tabs. Times by this device's clock. */
export interface UploadClock {
  /** The last upload began. */
  start?: number;
  /** When all early uploads will be back (see `EARLY`). */
  early?: number;
  /** It ended well. */
  done?: number;
  fails?: number;
  /** Not before. */
  next?: number;
  /** Bytes per ms, redundancy included. */
  uplink?: number;
  /** Cleanup ran. */
  cleaned?: number;
}
interface StoredBlocked extends Blocked { at: number }

export interface UploaderOptions {
  warnBeforeClosing: boolean;
  everyMs: number;
  meteredEveryMs: number;
}
interface View {
  folders: Array<[string, FolderState]>;
  totals: Totals["waiting"];
  clock: UploadClock;
  blocked?: StoredBlocked;
  full: boolean;
  remaining?: number;
  freeing: FreeingSpace[];
}

export type Cleaner = { /** Time until the daily run; `undefined`: turned off. */ nextIn(clock: UploadClock): number | undefined; /** Answers `true` if it stopped before it had deleted anything. */ run(auto: boolean): Promise<boolean>; freed(): Promise<number | undefined> };

export class Uploader {
  metered?: boolean;
  /** Set by `connect.ts`. */
  cleaner?: Cleaner;
  private view: View = { folders: [], totals: { bytes: 0, files: 0 }, clock: {}, full: false, freeing: [] };
  private channel: Channel;
  private readonly stops: Array<() => void> = [];
  private wake?: () => void;
  private ticking?: Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();
  private uploading = false;
  private closed = false;
  /** Before that it only listens: a page that still shows the approval link must not upload (CR5). */
  private started = false;
  /** The last change on this device, by the monotonic clock. */
  private changedAt = -Infinity;
  private unguard?: () => void;
  /** Changes were left from before when the app was opened. */
  private leftovers = false;
  private readonly unreadable = new Map<string, { path: string; error: Error }>();
  private readonly ahead = new Map<string, { sent: SentObject; pinnedAt?: number }>();
  private sending?: { hash: string; done: Promise<void> };
  private absorbing: Promise<unknown> = Promise.resolve();
  private changedKeys = new Set<string>();
  private looks = new Map<string, number>();
  /** By the monotonic clock: nothing of this kind before then, because it has just failed or another tab is at it. */
  private readonly pauses = { look: 0, upload: 0, clean: 0 };

  constructor(
    private readonly state: LocalState,
    private readonly sync: Sync,
    private readonly blobs: Blobs,
    private readonly folders: Folders,
    private readonly account: AccountCheck,
    private readonly crypto: CryptoImplementation,
    private readonly env: Env,
    private readonly tab: Tab,
    private readonly events: Events,
    /** Of this device and user: for the lock and the channel. */
    private readonly name: string,
    private readonly options: UploaderOptions,
    private readonly limitBytes: number,
    private readonly place: () => IndexdStatus["localStorage"]
  ) {
    this.channel = env.channel(name, (m) => this.receive(m as any));
    folders.onSaved = (conflicts) => { this.changedAt = env.monotonic(); this.channel.post({ t: "changed" }); if (conflicts.length) void this.deliver(); };
  }

  // --- life -----------------------------------------------------------------------------------

  async start(): Promise<void> {
    this.started = true;
    await this.reload();
    this.leftovers = this.view.folders.some(([, st]) => waits(st));
    // An upload that was interrupted: the feed says what arrived.
    this.stops.push(
      this.env.listen("hidden", () => void this.leaving().catch(() => {})),
      this.env.listen("online", () => { this.sync.distrust(); void this.look().catch(() => {}).finally(() => this.schedule()); })
    );
    const b = this.view.blocked;
    if (b) this.events.emit(await this.blockedEvent(b));
    this.schedule();
    void this.deliver();
  }
  close(): void {
    this.closed = true;
    this.unguard?.();
    this.wake?.();
    for (const s of this.stops) s();
    this.channel.close();
  }
  /** Every tab of this device, this one included. */
  private tell(e: IndexdEvent): void {
    this.events.emit(e);
    // An error loses its class and its fields on the way to another tab, so it is made again there.
    this.channel.post({ t: "event", e: e.type === "upload-blocked" ? { ...e, error: undefined } : e });
  }
  private received(e: IndexdEvent): IndexdEvent { return e.type === "upload-blocked" ? { ...e, error: errorFor({ reason: e.reason, path: e.path }, this.view) } : e; }

  private receive(m: { t: string; e?: IndexdEvent; keys?: string[] }): void {
    if (this.closed) return;
    if (m.t === "closed") { this.state.stop(() => new S5IndexdClosedError()); this.close(); return; }
    if (!this.started) return;
    if (m.t === "changed") this.changedAt = this.env.monotonic();
    if (m.t === "event") this.events.emit(this.received(m.e!));
    if (m.t === "door") this.onDoor?.();
    if (m.t === "keys") void this.noticeChanges(new Set(m.keys)).catch(() => {});
    if (m.t === "please") void this.upload("flush").catch(() => {});
    if (m.t === "conflicts") void this.deliver();
    void this.reload().then(() => this.schedule()).catch(() => {});
  }
  /** This device has another App Key now; the other tabs still have the old one. */
  approvedAnew(): void { this.channel.post({ t: "door" }); }
  /** Set by `connect.ts`. */
  onDoor?: () => void;
  /** The user has signed out here: the other tabs must not save into an emptied storage (R6-21). */
  signedOut(): void { this.channel.post({ t: "closed" }); }

  // --- what the app can ask -------------------------------------------------------------------

  private reloading?: Promise<void>;
  private reloadAgain = false;
  /** Read the shared state again. */
  async reload(): Promise<void> {
    if (this.reloading) { this.reloadAgain = true; return this.reloading; }
    this.reloading = (async () => {
      do {
        this.reloadAgain = false;
        const had = this.view.folders.some(([, st]) => waits(st));
        const full = await this.state.get<{ full: boolean; remaining: number }>("meta", "full");
        this.view = {
          folders: await this.state.all<FolderState>("folder"),
          totals: (await this.state.get<Totals>("meta", "totals"))?.waiting ?? { bytes: 0, files: 0 },
          clock: (await this.state.get<UploadClock>("meta", "clock")) ?? {},
          blocked: await this.state.get<StoredBlocked>("meta", "blocked"),
          full: full?.full === true,
          remaining: full?.remaining,
          freeing: (await this.state.get<FreeingSpace[]>("meta", "freeing")) ?? [],
        };
        this.folders.blocked = this.view.blocked?.reason;
        // Every tab, not only the one that was refused: this device may hold the last copies (D5.9).
        this.blobs.frozen = (await this.state.get("meta", "emptied")) !== undefined || (await this.state.get("meta", "withdrawn")) !== undefined;
        if (!had && this.view.folders.some(([, st]) => waits(st))) this.events.emit({ type: "waiting" });
      } while (this.reloadAgain);
      this.guard();
    })().finally(() => { this.reloading = undefined; });
    return this.reloading;
  }

  /** While something waits, the browser asks before it closes the page, and the upload begins. Listening all the time would keep some browsers from storing the page for "back". */
  private guard(): void {
    const wanted = this.options.warnBeforeClosing && this.started && !this.closed && this.view.folders.some(([, st]) => waits(st));
    if (wanted) this.unguard ??= this.env.guardClosing?.(() => { void this.leaving().catch(() => {}); return this.view.folders.some(([, st]) => waits(st)); });
    else { this.unguard?.(); this.unguard = undefined; }
  }

  status(): IndexdStatus {
    const w = this.view.folders.map(([, st]) => st).filter(waits);
    const since = Math.min(...w.map((st) => st.since ?? Infinity));
    const { blocked, clock } = this.view;
    return {
      online: this.env.online(),
      waiting: {
        folders: w.length,
        files: w.reduce((n, st) => n + Object.keys(st.f).length, 0),
        bytes: this.view.totals.bytes,
        limitBytes: this.limitBytes,
        ...(Number.isFinite(since) ? { since } : {}),
      },
      uploading: this.uploading,
      ...(clock.done !== undefined ? { lastUploadAt: clock.done } : {}),
      ...(blocked ? { blocked: { reason: blocked.reason, ...(blocked.path !== undefined ? { path: blocked.path } : {}) } } : !this.env.online() && w.length ? { blocked: { reason: "offline" as const } } : {}),
      storage: {
        full: this.view.full,
        ...(this.view.remaining !== undefined ? { reserveBytes: reserveLeft(this.view.remaining) } : {}),
        freeing: this.view.freeing,
      },
      localStorage: this.place(),
    };
  }
  /** Paths of files and folders with changes that are only on this device. */
  async waiting(): Promise<string[]> {
    await this.reload();
    return this.view.folders.flatMap(([, st]) => (waits(st) ? (Object.keys(st.ch).length ? Object.keys(st.ch).map((k) => (st.path ? `${st.path}/` : "") + k.slice(2)) : [st.path]) : [])).sort();
  }

  /** Up to and including the save with this number: is anything of it still waiting? */
  private async waitsUpTo(no: number): Promise<boolean> {
    await this.reload();
    return this.view.folders.some(([, st]) => waits(st) && (Object.keys(st.ch).length === 0 || Object.values(st.ch).some((n) => n <= no)));
  }

  async flush(signal?: AbortSignal): Promise<void> {
    const no = (await this.state.get<number>("meta", "save")) ?? 0;
    const asked = this.env.now();
    let rounds = 0;
    for (;;) {
      this.state.check();
      if (!(await this.waitsUpTo(no))) return;
      const did = await awaitWithSignal(this.upload("flush", no), signal, "write").catch((e) => { throw publicFailure(e); });
      if (did) {
        // It ran, and something is still waiting. That is a matter of moments, never of many rounds.
        if (++rounds > 20) throw new S5IndexerUnavailableError("Some changes could not be uploaded, and the reason is not known. They stay on this device.");
        if (rounds > 1) await sleep(this.env, 250, signal, "write");
        continue;
      }
      // Another tab has the lock: it does the work.
      this.channel.post({ t: "please" });
      await sleep(this.env, 500, signal, "write");
      await this.reload();
      const b = this.view.blocked;
      if (b && b.at >= asked && (await this.waitsUpTo(no))) throw errorFor(b, this.view);
    }
  }

  // --- when (D5.7) ----------------------------------------------------------------------------

  private get isMetered(): boolean { return this.metered ?? this.env.metered(); }
  private startAgo(): number {
    const { start } = this.view.clock;
    const ago = start === undefined ? Infinity : this.env.now() - start;
    return ago < 0 ? Infinity : ago; // the device's clock was put back
  }
  /** In how many ms the next upload is due; `undefined`: nothing to do, or nothing can be done. */
  private uploadIn(): number | undefined {
    const w = this.view.folders.map(([, st]) => st).filter(waits);
    const { blocked, clock } = this.view;
    if (!w.length || !this.env.online() || blocked?.reason === "account-emptied" || blocked?.reason === "update-required") return undefined;
    const now = this.env.now();
    const notBefore = clock.next === undefined ? 0 : Math.min(Math.max(0, clock.next - now), HOUR);
    if (clock.fails) return notBefore;
    const fresh = w.reduce((n, st) => n + Object.values(st.fresh).reduce((a, b) => a + b, 0), 0);
    if (fresh >= NEW_FILES_BYTES && !this.sending) return notBefore; // while a large file is on its way the ordinary rule holds
    const since = Math.min(...w.map((st) => st.since ?? now));
    const every = this.isMetered ? this.options.meteredEveryMs : this.options.everyMs;
    let wait = Math.max(FIRST_AFTER_MS - Math.max(0, now - since), every - this.startAgo());
    if (!this.isMetered) wait = Math.min(wait, Math.max(QUIET_MS - (this.env.monotonic() - this.changedAt), this.earlyIn(EARLY_KEPT + 1)));
    if (this.leftovers) wait = Math.min(wait, this.leaveWait());
    return Math.max(0, wait, notBefore);
  }
  /** Time until `n` early uploads are left. */
  private earlyIn(n: number): number {
    const { everyMs } = this.options;
    // Never more than all of them: the clock may have been put back.
    const owed = Math.min(Math.max(0, (this.view.clock.early ?? 0) - this.env.now()), EARLY * everyMs);
    return Math.max(0, owed - (EARLY - n) * everyMs);
  }
  private leaveWait(): number { return this.isMetered ? this.options.meteredEveryMs - this.startAgo() : this.earlyIn(1); }
  private async leaving(): Promise<void> {
    if (!UPLOAD_ON_LEAVE || this.closed) return;
    await this.reload();
    if (this.uploadIn() !== undefined && this.leaveWait() <= 0 && (this.view.clock.next ?? 0) <= this.env.now()) await this.upload("clock").catch(() => {});
  }
  /** Time until the next look at an upload that is not confirmed. */
  private lookIn(): number | undefined {
    let at = Infinity;
    for (const [pk, st] of this.view.folders) for (const s of st.seen) {
      if (s.own === undefined) continue;
      const looked = this.looks.get(pk) ?? 0;
      for (const after of LOOKS_MS) if (looked < s.own + after) { at = Math.min(at, s.own + after); break; }
      if (looked >= s.own + LOOKS_MS[1]) at = Math.min(at, looked + MINUTE);
    }
    return at === Infinity || !this.env.online() ? undefined : Math.max(0, at - this.env.now()) + 1;
  }

  /** One timer for everything that is due later. */
  schedule(): void {
    this.wake?.();
    this.wake = undefined;
    if (this.closed || !this.started) return;
    if (this.folders.lacks && this.env.online() && !this.stopped) void this.folders.bringHere().catch(() => {});
    const pause = (what: keyof typeof this.pauses, ms: number | undefined) => (ms === undefined ? undefined : Math.max(ms, this.pauses[what] - this.env.monotonic()));
    const times = [pause("upload", this.uploadIn()), pause("look", this.lookIn()), pause("clean", this.cleanIn())].filter((t): t is number => t !== undefined);
    if (times.length) this.wake = this.env.timer(() => { this.wake = undefined; void this.tick(); }, Math.min(...times));
  }
  private cleanIn(): number | undefined {
    if (!this.view.full || !this.cleaner || !this.env.online() || this.stopped) return undefined;
    // In a full account no upload succeeds, so cleanup does not wait for one: once a day, because old
    // versions may be all that fills it, and whenever deleted space is due.
    const daily = this.cleaner.nextIn(this.view.clock);
    if (daily === undefined || !this.view.freeing.length) return daily;
    // The time is the indexer's. If this device's clock is ahead, cleanup finds nothing yet and tries again in 10 minutes.
    const from = Math.min(...this.view.freeing.map((f) => f.from));
    const due = Math.max(from + 1000 - this.env.now(), 0);
    return due <= HOUR ? due : Math.min(daily, due); // not twice within an hour, the first time for nothing
  }
  private get stopped(): boolean { const r = this.view.blocked?.reason; return r === "account-emptied" || r === "update-required" || r === "approval-withdrawn"; }

  private tick(): Promise<void> {
    this.ticking ??= (async () => {
      try {
        if (this.closed) return;
        const may = (what: keyof typeof this.pauses, ms: number | undefined) => ms !== undefined && ms <= 1 && this.pauses[what] <= this.env.monotonic();
        const pause = (what: keyof typeof this.pauses, ms: number) => { this.pauses[what] = this.env.monotonic() + ms; };
        await this.reload();
        if (may("look", this.lookIn())) await this.look().catch(() => pause("look", MINUTE));
        await this.reload();
        if (may("upload", this.uploadIn())) {
          const did = await this.upload("clock").catch(() => true);
          await this.reload();
          // Another tab is at it, or what waits cannot go yet (a large file is still being sent): not again at once.
          if (!did) pause("upload", 10_000); else if (this.uploadIn() === 0) pause("upload", MINUTE);
        }
        await this.reload();
        if (may("clean", this.cleanIn())) pause("clean", await this.clean().catch(() => 10 * MINUTE));
      } catch {
        // Closed meanwhile, or the storage failed: the next call of the app reports it. Not again at once, or a
        // storage that stays broken would keep the processor busy (SR8).
        for (const what of ["look", "upload", "clean"] as const) this.pauses[what] = Math.max(this.pauses[what], this.env.monotonic() + MINUTE);
      } finally {
        this.ticking = undefined;
        this.schedule();
      }
    })();
    return this.ticking;
  }
  /** Answers how long to wait at least before the next time. */
  private async clean(): Promise<number> {
    const before = await this.cleaner!.freed();
    if (await this.cleaner!.run(true)) return 6 * HOUR; // it stopped, and that does not change within minutes
    const after = await this.cleaner!.freed();
    return before !== undefined && after !== undefined && after > before ? MINUTE : 10 * MINUTE;
  }
  /** Space has come back, or may have: uploads may go on. */
  async roomAgain(): Promise<void> {
    await this.state.transact(async (tx) => { const c = (await tx.get<UploadClock>("meta", "clock")) ?? {}; delete c.next; delete c.fails; delete c.start; delete c.early; tx.put("meta", "clock", c); });
    await this.reload();
    this.schedule();
  }

  // --- taking in what others have stored ------------------------------------------------------

  /** Before a read of the app: news first, if they can be had quickly. */
  async refresh(opts: { fresh?: boolean; signal?: AbortSignal }): Promise<void> {
    await this.sync.refresh(opts);
    if (this.changedKeys.size) void this.absorbAll().catch(() => {});
    await this.absorbing.catch(() => {});
  }
  /** Called by the sync, for each key whose records have changed. */
  onKeys(keys: Set<string>): void {
    for (const k of keys) this.changedKeys.add(k);
    this.channel.post({ t: "keys", keys: [...keys] });
    void this.absorbAll().catch(() => {});
  }

  /** Bring folders with changes up to the stored versions; without `every` only those that have changed there. */
  private absorbAll(every = false): Promise<void> {
    const work = this.absorbing.catch(() => {}).then(async () => {
      const keys = this.changedKeys;
      this.changedKeys = new Set();
      const changed = new Set(keys);
      for (const [pk, st] of await this.state.all<FolderState>("folder")) {
        if (!every && !keys.has(pk) && !this.unreadable.has(pk)) continue;
        try {
          const news = await this.folders.absorb(pk);
          this.unreadable.delete(pk);
          if (news.changed) changed.add(pk);
          this.tellNews(news);
        } catch (e) {
          if (!isS5BlobUnavailableError(e) && !isS5BlobNotFoundError(e)) throw e;
          this.unreadable.set(pk, { path: st.path, error: e as Error });
        }
      }
      await this.folders.settleLoose().catch((e) => { if (!isS5BlobUnavailableError(e) && !isS5BlobNotFoundError(e)) throw e; });
      await this.noticeChanges(changed);
      if (changed.size) this.channel.post({ t: "keys", keys: [...changed] });
    });
    this.absorbing = work.catch(() => {});
    return work;
  }
  private tellNews(news: FolderNews): void {
    for (const s of news.superseded) this.tell({ type: "write-superseded", ...s });
    if (news.conflicts.length) { this.channel.post({ t: "conflicts" }); void this.deliver(); }
  }
  /** Folders this tab has opened look different now. */
  private async noticeChanges(keys: Set<string>): Promise<void> {
    const paths: string[] = [];
    for (const pk of keys) {
      if (!this.tab.opened.has(pk)) continue;
      const { entry } = await this.folders.view(this.state, pk);
      const now = entry && hex(entry.bytes);
      if (now === this.tab.opened.get(pk)) continue;
      const before = this.tab.opened.get(pk);
      this.tab.opened.set(pk, now);
      const path = this.tab.paths.get(pk);
      if (path !== undefined && !(before && now && blobOf(signedEntry(unhex(before), this.crypto).entry) === blobOf(signedEntry(unhex(now), this.crypto).entry))) paths.push(path);
    }
    if (paths.length) this.events.emit({ type: "folders-changed", paths: paths.sort() });
  }

  /** Conflicts are kept until an app on this device has been told (OD7). */
  private delivering?: Promise<void>;
  deliver(): Promise<void> {
    if (!this.events.heard || this.closed) return Promise.resolve();
    this.delivering ??= (async () => {
      const unlock = await this.env.locks.tryLock(`${this.name}/conflicts`);
      if (!unlock) return;
      try {
        for (;;) {
          const list = (await this.state.get<StoredConflict[]>("meta", "conflicts")) ?? [];
          if (!list.length) return;
          for (const c of list) this.tell({ type: "conflict", path: c.path, ...(c.copyPath !== undefined ? { copyPath: c.copyPath } : {}) });
          const told = new Set(list.map((c) => c.id));
          await this.state.transact(async (tx) => tx.put("meta", "conflicts", ((await tx.get<StoredConflict[]>("meta", "conflicts")) ?? []).filter((c) => !told.has(c.id))));
        }
      } finally { unlock(); }
    })().catch(() => {}).finally(() => { this.delivering = undefined; });
    return this.delivering;
  }

  /** Look at uploads that are not confirmed, and at the neighbours of their folders (D5.8). */
  async look(): Promise<void> {
    const began = this.env.now();
    await this.sync.sync();
    await this.absorbAll(true);
    await this.folders.neighbours(true, new Set(this.unreadable.keys()));
    for (const [pk, st] of await this.state.all<FolderState>("folder")) {
      this.looks.set(pk, began);
      if (st.seen.some((s) => s.own !== undefined) && !this.unreadable.has(pk)) await this.folders.confirm(pk, began - LOOKS_MS[1]);
    }
    const there = new Set((await this.state.all("folder")).map(([pk]) => pk));
    for (const pk of this.looks.keys()) if (!there.has(pk)) this.looks.delete(pk);
    // What is confirmed is a mere copy now, and may be removed to make room.
    if (this.env.monotonic() - this.tidied > HOUR) { this.tidied = this.env.monotonic(); await this.blobs.tidy(); } else await this.blobs.makeRoom();
    await this.reload();
    void this.deliver();
  }
  private tidied = 0;

  // --- uploading ------------------------------------------------------------------------------

  private held = 0;
  private release?: () => void;
  /** The lock of the tabs. This tab may take it more than once. `undefined`: another tab has it. */
  async lock(): Promise<(() => void) | undefined> {
    if (!this.release) {
      const r = await this.env.locks.tryLock(this.name);
      if (!r) return undefined;
      if (this.release) r(); else this.release = r;
    }
    this.held++;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      if (--this.held === 0) { this.release?.(); this.release = undefined; }
    };
  }
  /** Uploads and cleanup of this tab follow one another. */
  exclusive<T>(work: () => Promise<T>): Promise<T | undefined> {
    const p = this.tail.then(async () => {
      const unlock = await this.lock();
      if (!unlock) return undefined;
      try { return await work(); } finally { unlock(); }
    });
    this.tail = p.catch(() => {});
    return p;
  }

  /** `false`: another tab is at it. Rejects with the reason if nothing could be uploaded. */
  private async upload(mode: "clock" | "flush", no?: number): Promise<boolean> {
    let failure: { e: unknown } | undefined;
    const did = await this.exclusive(async () => {
      if (this.closed) throw new S5IndexdClosedError();
      if (mode === "clock") { await this.reload(); if (this.uploadIn() !== 0 && this.leaveWait() > 0) return true; } // another tab has just done it
      if (no !== undefined && !(await this.waitsUpTo(no))) return true; // shared with the call before
      this.uploading = true;
      try {
        await releaseUpload(this.folders);
        await this.groups(mode, no);
        await this.setClock((c) => { delete c.fails; delete c.next; c.done = this.env.now(); });
        await this.unblock();
      } catch (e) {
        failure = { e };
        if (!isS5IndexdClosedError(e) && !(isS5IndexdUpdateRequiredError(e) && e.reason === "newer-tab")) await this.failed(e);
      } finally {
        this.uploading = false;
        await releaseUpload(this.folders).catch(() => {});
        await this.reload().catch(() => {});
        this.channel.post({ t: "changed" });
      }
      return true;
    });
    this.schedule();
    if (failure) throw failure.e;
    if (did && this.cleaner?.nextIn(this.view.clock) === 0 && !this.isMetered && !this.closed) void this.cleaner.run(true).catch(() => {});
    return did === true;
  }
  private setClock(work: (c: UploadClock) => void): Promise<void> {
    return this.state.transact(async (tx) => { const c = (await tx.get<UploadClock>("meta", "clock")) ?? {}; work(c); tx.put("meta", "clock", c); });
  }

  private async gates(): Promise<void> {
    this.state.check();
    if (await this.account.emptied()) throw new S5IndexdAccountEmptiedError();
    if (((await this.state.get<string[]>("meta", "newer")) ?? []).length) throw new S5IndexdUpdateRequiredError("newer-release");
  }

  /** The newest stored versions, with this device's changes put onto them. */
  private async catchUp(): Promise<void> {
    const before = await this.state.all<FolderState>("folder");
    if (before.some(([, st]) => st.seen[st.seen.length - 1].e === null)) await this.sync.settle();
    await this.sync.sync();
    await this.absorbAll(true);
    for (const [pk, st] of await this.state.all<FolderState>("folder")) if (isWaiting(st) && !this.unreadable.has(pk)) await this.folders.settleUnchanged(pk);
    if (await this.folders.neighbours(true, new Set(this.unreadable.keys()))) { this.channel.post({ t: "conflicts" }); void this.deliver(); }
  }

  private async groups(mode: "clock" | "flush", no?: number): Promise<void> {
    let conflicts = 0;
    again: for (;;) {
      await this.gates();
      await this.catchUp();
      await this.gates();
      this.dropOldAhead();
      const { uplink } = (await this.state.get<UploadClock>("meta", "clock")) ?? {};
      const limit = groupLimit(uplink === undefined ? undefined : uplink / 3, GROUP_MAX_SEND_MS, slabBytes(SMALL_PROFILE));
      const make = (removalsOnly: boolean) => plan(this.folders, { limit, unreadable: new Set(this.unreadable.keys()), ahead: new Map([...this.ahead].map(([h, a]) => [h, a.sent])), removalsOnly });
      let p = await make(false);
      let full: S5IndexdStorageFullError | undefined;
      /** A large file does not fit into the account. That stops neither the others nor any delete (CR2). */
      let largeFull = false;
      for (const large of p?.large ?? []) {
        if (this.sending) break;
        try { await this.sendAhead(large); largeFull = false; full = undefined; break; } catch (e) {
          if (isS5BlobNotFoundError(e) && (await this.folders.giveUp(e.cid))) continue again;
          if (!isS5IndexdStorageFullError(e)) throw e;
          largeFull = true;
          full = e;
        }
      }
      if (p && p.group.entries.length) {
        const room = await this.room(p.bytes);
        if (!room.ordinary) {
          full = room.error;
          largeFull = false;
          p = room.removals ? await make(true) : undefined;
        }
      } else if (largeFull) {
        largeFull = false;
        p = (await this.room(0)).removals ? await make(true) : undefined;
      }
      if (p && p.group.entries.length) {
        try {
          await this.store(p, full !== undefined && !largeFull);
          conflicts = 0;
        } catch (e) {
          if (isS5BlobNotFoundError(e) && (await this.folders.giveUp(e.cid))) { await releaseUpload(this.folders); continue; }
          if (!isRevisionConflict(e)) throw e;
          if (++conflicts >= 3) throw new S5IndexdWriteConflictError();
          await releaseUpload(this.folders);
          continue;
        }
        await releaseUpload(this.folders);
      } else if (!p?.left && !full) {
        // Nothing is waiting any more, or only what a problem holds back.
        if (this.unreadable.size) throw this.unreadableError();
        if (mode === "clock" || no === undefined || !(await this.waitsUpTo(no))) return;
      }
      if (largeFull) continue; // now what only removes something
      if (full) { if (no !== undefined && !(await this.waitsUpTo(no))) return; if (!(await this.anyWaiting())) return; throw full; }
      if (p?.more) continue;
      if (mode === "clock") { if (this.unreadable.size) throw this.unreadableError(); return; }
      if (no === undefined ? !(await this.anyWaiting()) : !(await this.waitsUpTo(no))) return;
      if (this.sending) { await this.sending.done; continue; }
      if (this.unreadable.size) throw this.unreadableError();
      if (!p?.group.entries.length && !p?.large.length) return; // only folders that are being created this moment
    }
  }
  private async anyWaiting(): Promise<boolean> { return (await this.state.all<FolderState>("folder")).some(([, st]) => waits(st)); }
  private unreadableError(): Error {
    const [pk, { path, error }] = [...this.unreadable][0];
    const gone = isS5BlobNotFoundError(error);
    return new S5DirectoryLoadError(`The stored version of the folder "${path}" cannot be read, so this device's changes to it are not uploaded.` + (gone ? " Its contents are gone from the storage; repairDirectory() puts this device's version in its place." : ""), {
      retryable: true, reason: gone ? "blob-not-found" : "blob-unavailable", path, publicKey: pk,
    } as any);
  }

  private async store(p: Plan, full: boolean): Promise<void> {
    // An upload that sends more than a small slab counts for several.
    const costs = sentBytes(p.group.blobs.reduce((n, b) => n + b.size, 0)) / sentBytes(1);
    await this.setClock((c) => {
      const now = this.env.now(), { everyMs } = this.options;
      c.start = now;
      c.early = Math.min(Math.max(now, c.early ?? 0) + costs * everyMs, now + EARLY * everyMs);
    });
    this.leftovers = false;
    await this.reload();
    const hooks = {
      step: async () => { if (this.closed) throw new S5IndexdClosedError(); await this.state.get("meta", "clock"); this.state.check(); },
      check: async () => {
        await this.gates();
        await this.account.check();
        await this.absorbing;
        if (await this.folders.neighbours(false, new Set(this.unreadable.keys()))) throw revisionConflict();
      },
      records: (records: Array<{ object: string; entry: any }>) => this.state.transact((tx) => this.folders.aboutToPin(tx, records)),
    };
    let result: StoredGroup | undefined;
    let stored = [] as StoredGroup["stored"];
    try {
      result = await storeGroup(this.blobs, p.group, hooks);
      stored = result.stored;
    } catch (e: any) {
      stored = e?.stored ?? [];
      throw e;
    } finally {
      for (const e of stored) await this.folders.uploaded(e);
      const now = this.env.now();
      for (const b of p.group.blobs) { const a = b.sent && this.ahead.get(b.hash); if (a) a.pinnedAt ??= now; }
      if (result) for (const b of p.group.blobs) if (b.sent) this.ahead.delete(b.hash);
      await this.reload();
      if (stored.length) {
        const paths = stored.map((e) => p.paths.get(hex(e.entry.pk))!).sort();
        this.tell({ type: "uploaded", paths, remaining: this.status().waiting.files });
        await this.unblock(true);
      }
    }
    if (result && result.sendMs > 100) await this.setClock((c) => { c.uplink = result!.sentBytes / result!.sendMs; });
    if (full && p.removes) await this.announceFreeing();
  }

  // --- room (D5.6, R6-8) ----------------------------------------------------------------------

  private async room(bytes: number): Promise<{ ordinary: boolean; removals: boolean; error?: S5IndexdStorageFullError }> {
    const a = await this.sync.port.account();
    const slab = slabBytes(SMALL_PROFILE);
    const p = profileFor(bytes);
    const ordinary = a.remainingBytes - slabsFor(bytes, p) * slabBytes(p) >= RESERVE_BYTES;
    if (bytes > 0) await this.state.transact(async (tx) => tx.put("meta", "full", { full: !ordinary, remaining: a.remainingBytes }));
    if (ordinary) return { ordinary, removals: true };
    const { freeing } = this.view;
    // The last slab only if space for a whole one comes back: otherwise small deletes use it up for nothing.
    const removals = a.remainingBytes >= 2 * slab || (a.remainingBytes >= slab && freeing.reduce((n, f) => n + f.bytes, 0) >= slab);
    return { ordinary, removals, error: new S5IndexdStorageFullError({ scope: "app", maxBytes: a.maxBytes, usedBytes: a.usedBytes, reserveBytes: reserveLeft(a.remainingBytes), freeing }) };
  }
  /** Set by `connect.ts`: how many bytes cleanup will give back, by what is listed now. */
  freeable?: () => Promise<{ bytes: number; from: number }>;
  private async announceFreeing(): Promise<void> {
    if (!this.freeable) return;
    // Only a figure: the delete is stored, whatever comes of this. Without one cleanup still runs when it is time.
    const { bytes, from } = await this.freeable().catch(async () => ({ bytes: 0, from: (await this.indexerTime()) + 24 * HOUR }));
    const line = await this.state.transact(async (tx) => {
      const old = (await tx.get<FreeingSpace[]>("meta", "freeing")) ?? [];
      const l: FreeingSpace = { bytes: Math.max(0, bytes - old.reduce((n, f) => n + f.bytes, 0)), from };
      tx.put("meta", "freeing", [...old, l]);
      return l;
    });
    await this.reload();
    this.tell({ type: "space-freeing", ...line });
  }

  // --- large files (D5.6) ---------------------------------------------------------------------

  private dropOldAhead(): void {
    for (const [h, a] of this.ahead) if (a.pinnedAt !== undefined && this.env.now() - a.pinnedAt > AHEAD_REUSE_MS) this.ahead.delete(h);
  }
  /** Send the data of a file that is too large for a group. The lock stays with this tab; other changes go on. */
  private async sendAhead({ hash, size }: { hash: string; size: number }): Promise<void> {
    const room = await this.room(size);
    if (!room.ordinary) throw room.error;
    const data = (await this.blobs.local(hash)) ?? (await this.blobs.read(hash));
    const unlock = await this.lock();
    if (!unlock) return;
    const p = profileFor(size);
    const took = stopwatch(this.env);
    const done = this.sync.port.send([{ data, metadata: encodeBlobRecord(unhex(hash), size) }], p, SEND_LARGE_MS).then(
      async ([sent]) => {
        this.ahead.set(hash, { sent });
        if (took() > 100) await this.setClock((c) => { c.uplink = sentBytes(size, p) / took(); });
      }
    ).finally(() => {
      this.sending = undefined;
      unlock();
    });
    this.sending = { hash, done };
    done.then(() => { if (!this.closed) void this.upload("flush").catch(() => {}); }, (e) => { if (!this.closed) void this.failed(e).then(() => this.schedule()).catch(() => {}); });
  }

  // --- failures (D5.9) ------------------------------------------------------------------------

  private async failed(e: unknown): Promise<void> {
    if (isPortError(e, "forbidden")) {
      const a = await this.sync.port.account().catch(() => undefined);
      if (a && a.remainingBytes < slabBytes(SMALL_PROFILE)) e = new PortError("app-full", e.text);
      else e = new PortError("refused", e.text);
    }
    const reason = reasonOf(e, this.env.online());
    if (reason === "approval-withdrawn" || reason === "access-refused") this.onDoor?.();
    const path = isS5DirectoryLoadError(e) ? e.path : undefined;
    if (reason === "storage-full") await this.state.transact(async (tx) => { const f = await tx.get<{ remaining: number }>("meta", "full"); tx.put("meta", "full", { full: true, remaining: f?.remaining ?? 0 }); });
    await this.setClock((c) => {
      c.fails = (c.fails ?? 0) + 1;
      const wait = reason === "storage-full" || reason === "approval-withdrawn" || reason === "access-refused" ? HOUR : RETRY_MS[Math.min(c.fails, RETRY_MS.length) - 1];
      c.next = this.env.now() + wait;
    });
    await this.block(reason, e, path);
  }
  /** Uploading has stopped; tell every tab once. */
  async block(reason: BlockedReason, e?: unknown, path?: string): Promise<void> {
    const at = this.env.now();
    const isNew = await this.state.transact(async (tx) => {
      const old = await tx.get<StoredBlocked>("meta", "blocked");
      // Kept apart, because another reason may take its place (a wrong clock, for example) (CK2).
      if (reason === "approval-withdrawn") tx.put("meta", "withdrawn", { at });
      // What this device must not forget is not covered up by a lost connection.
      if (old && (old.reason === "approval-withdrawn" || old.reason === "account-emptied") && (reason === "offline" || reason === "indexer-unavailable")) return false;
      tx.put("meta", "blocked", { reason, ...(path !== undefined ? { path } : {}), at } satisfies StoredBlocked);
      return old?.reason !== reason || old.path !== path;
    });
    await this.reload();
    if (isNew) this.tell(await this.blockedEvent({ reason, ...(path !== undefined ? { path } : {}), at }, e));
  }
  private async blockedEvent(b: StoredBlocked, e?: unknown): Promise<IndexdEvent> {
    const error = e === undefined ? errorFor(b, this.view) : publicFailure(e);
    const event: IndexdEvent = { type: "upload-blocked", reason: b.reason, error, ...(b.path !== undefined ? { path: b.path } : {}) };
    if (b.reason !== "approval-withdrawn" && b.reason !== "account-emptied") return event;
    const found = await survey(this.folders);
    return { ...event, filesHere: found.here, filesNotUploaded: this.view.totals.files, ...(b.reason === "account-emptied" ? { filesGone: found.gone.length } : {}) };
  }

  /** Uploading works again. `partly`: only if what blocked it was the connection. */
  async unblock(partly = false): Promise<void> {
    const was = await this.state.transact(async (tx) => {
      tx.delete("meta", "withdrawn"); // the account has just answered
      const old = await tx.get<StoredBlocked>("meta", "blocked");
      if (!old || (partly && old.reason !== "offline" && old.reason !== "indexer-unavailable")) return undefined;
      tx.delete("meta", "blocked");
      return old;
    });
    if (!was) return;
    await this.reload();
    this.tell({ type: "upload-resumed" });
  }
  /** After cleanup: is it still full? Only an upload would say so otherwise, and perhaps nothing waits (CK10). */
  async measure(): Promise<void> { await this.room(1); await this.reload(); }
  /** Newest time seen at the indexer. */
  async indexerTime(): Promise<number> { return (await this.state.get<CursorItem>("meta", "cursor"))?.newest ?? 0; }
}

export const waits = (st: FolderState): boolean => isWaiting(st) && !st.loose;
const reserveLeft = (remaining: number): number => Math.min(RESERVE_BYTES, Math.floor(remaining / slabBytes(SMALL_PROFILE)) * slabBytes(SMALL_PROFILE));

export function reasonOf(e: unknown, online: boolean): BlockedReason {
  if (isPortError(e)) {
    switch (e.kind) {
      case "app-full": case "account-full": return "storage-full";
      case "withdrawn": return "approval-withdrawn";
      case "refused": case "forbidden": case "held": return "access-refused";
      case "clock": return "clock";
      default: return online ? "indexer-unavailable" : "offline";
    }
  }
  if (isS5IndexdStorageFullError(e)) return "storage-full";
  if (isS5IndexdWriteConflictError(e)) return "write-conflict";
  if (isS5IndexdAccountEmptiedError(e)) return "account-emptied";
  if (isS5IndexdUpdateRequiredError(e)) return "update-required";
  if (isS5IndexdLocalStorageError(e)) return "local-storage";
  if (e instanceof TooSlowError) return "too-slow";
  if (isS5DirectoryLoadError(e) || isS5BlobNotFoundError(e) || isS5BlobUnavailableError(e)) return "folder-unreadable";
  return online ? "indexer-unavailable" : "offline";
}
/** What `flush()` rejects with, and what `upload-blocked` carries. */
function publicFailure(e: unknown): Error {
  if (e instanceof TooSlowError) return tooSlow();
  if (isPortError(e, "forbidden")) return publicError(new PortError("refused", e.text));
  return publicError(e);
}
const tooSlow = () => new S5IndexerUnavailableError("This connection is too slow: not even a small upload is finished within ten minutes. The changes stay on this device.");
/** The same by the reason alone: after a reload, or in another tab. */
export function errorFor(b: Blocked, view: { freeing: FreeingSpace[]; remaining?: number }): Error {
  switch (b.reason) {
    case "storage-full": return new S5IndexdStorageFullError({ scope: "app", freeing: view.freeing, ...(view.remaining !== undefined ? { reserveBytes: reserveLeft(view.remaining) } : {}) });
    case "approval-withdrawn": return new S5IndexdApprovalError("withdrawn");
    case "access-refused": return new S5IndexdApprovalError("refused");
    case "account-emptied": return new S5IndexdAccountEmptiedError();
    case "update-required": return new S5IndexdUpdateRequiredError("newer-release");
    case "clock": return new S5IndexdEnvironmentError("clock");
    case "write-conflict": return new S5IndexdWriteConflictError();
    case "local-storage": return new S5IndexdLocalStorageError("unavailable");
    case "too-slow": return tooSlow();
    case "folder-unreadable": return new S5DirectoryLoadError(`The stored version of the folder "${b.path ?? ""}" cannot be read, so this device's changes to it are not uploaded.`, { retryable: true, path: b.path });
    default: return new S5IndexerUnavailableError();
  }
}
