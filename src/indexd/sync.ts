/**
 * Learning from the feed what is in the account, and knowing when that knowledge is good enough to
 * say "it is not there" (D4.3, D4.5).
 *
 * A live object can be missing from the listing for a moment. So nothing is called absent before a
 * SECOND look, `SETTLE_MS` after the first one. What is found is given out at once.
 */
import type { CryptoImplementation } from "../api/crypto.js";
import { S5AbortError } from "../identity/errors.js";
import { awaitWithSignal } from "../util/abort.js";
import { LIST_MAX, LIST_SEEN_MAX, LIST_PAGE, READ_MS, REQUEST_MS, SETTLE_MS, type Profile } from "./assumed.js";
import { bounded, inParallel, sleep, type Env } from "./env.js";
import { PortError, S5IndexdClosedError, isPortError, publicError } from "./errors.js";
import { applyEvent, prepareEvent, type PreparedEvent } from "./index-store.js";
import type { LocalState, Tx } from "./local-store.js";
import type { FeedCursor, FeedEvent, PortAccount, SentObject, SiaPort, SlabPart, Upload } from "./port.js";

/** After a pause of this long two looks are needed again. */
const LONG_PAUSE_MS = 60_000;
/** After a failed sync, ordinary reads do not try again for this long. */
const OFFLINE_MS = 30_000;
/** The longest an ordinary read waits for news. */
const READ_WAITS_MS = 3000;

/** The connection to the indexer. `get` rejects with a `PortError` while there is none. */
export interface Link {
  get(signal?: AbortSignal): Promise<SiaPort>;
  /** Give up the connection there is and make a new one. Rejects with the reason if this app is not welcome any more. */
  renew?(): Promise<unknown>;
}

/** Every request ends within a known time, whatever the other side does. */
export class BoundedPort {
  private readonly running = new Set<AbortController>();
  private closed = false;
  constructor(private readonly env: Env, private readonly link: Link, private readonly maxLines = LIST_MAX, private readonly maxSeen = LIST_SEEN_MAX) {}
  private async ask<T>(ms: number, work: (port: SiaPort, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closed) throw new S5IndexdClosedError();
    const stop = new AbortController();
    const onAbort = () => stop.abort(signal!.reason);
    if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
    this.running.add(stop);
    try {
      return await bounded(this.env, ms, async (s) => work(await this.link.get(s), s), stop.signal);
    } catch (e) {
      if (this.closed) throw new S5IndexdClosedError();
      if (!isPortError(e, "refused", "forbidden") || !this.link.renew) throw e;
      // An open connection does not say clearly that the user has removed the app. A new one does.
      await bounded(this.env, REQUEST_MS, () => this.link.renew!(), stop.signal).catch((why) => { if (isPortError(why, "withdrawn", "clock")) throw why; });
      throw e;
    } finally {
      this.running.delete(stop);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  /** End what is running, or its time limit would keep a Node process alive for as long (CK11). */
  close(): void {
    this.closed = true;
    for (const r of this.running) r.abort(new S5IndexdClosedError());
  }
  list(after: FeedCursor | undefined, signal?: AbortSignal): Promise<FeedEvent[]> { return this.ask(REQUEST_MS, (p, s) => p.list(after, LIST_PAGE, s), signal); }
  listSlabs(after: FeedCursor | undefined, signal?: AbortSignal): Promise<Array<FeedCursor & { slabs?: SlabPart[] }>> { return this.ask(REQUEST_MS, (p, s) => p.listSlabs(after, LIST_PAGE, s), signal); }
  exists(id: string, signal?: AbortSignal): Promise<boolean> { return this.ask(REQUEST_MS, (p, s) => p.exists(id, s), signal); }
  read(id: string, signal?: AbortSignal): Promise<Uint8Array> { return this.ask(READ_MS, (p, s) => p.read(id, s), signal); }
  send(items: Upload[], profile: Profile, ms: number, signal?: AbortSignal): Promise<SentObject[]> { return this.ask(ms, (p, s) => p.send(items, profile, s), signal); }
  /** Repeated once if the reply is lost: pinning again changes nothing (D7.4). */
  async pin(object: SentObject, signal?: AbortSignal): Promise<void> {
    try { await this.ask(REQUEST_MS, (p, s) => p.pin(object, s), signal); } catch (e) {
      if (!(e instanceof PortError) || e.kind !== "unavailable") throw e;
      await this.ask(REQUEST_MS, (p, s) => p.pin(object, s), signal);
    }
  }
  touch(id: string, signal?: AbortSignal): Promise<void> { return this.ask(REQUEST_MS, (p, s) => p.touch(id, s), signal); }
  remove(id: string, signal?: AbortSignal): Promise<void> { return this.ask(REQUEST_MS, (p, s) => p.remove(id, s), signal); }
  prune(before?: number, signal?: AbortSignal): Promise<void> { return this.ask(REQUEST_MS, (p, s) => p.prune(before, s), signal); }
  account(signal?: AbortSignal): Promise<PortAccount> { return this.ask(REQUEST_MS, (p, s) => p.account(s), signal); }

  /**
   * The whole listing behind a cursor, and its last line. Delete lines stay in it for ever, so in an old account
   * they are nearly all of it. If it is longer than a page, `known` is asked for a test, and from then on only the
   * delete lines of objects that pass it, or that are in this listing, are kept (SR9).
   */
  async listAll(after?: FeedCursor, signal?: AbortSignal, known?: () => Promise<(id: string) => boolean>): Promise<{ lines: FeedEvent[]; last?: FeedEvent }> {
    const lines: FeedEvent[] = [];
    const live = new Set<string>();
    let matters: ((id: string) => boolean) | undefined;
    const last = await this.pages((c) => this.list(c, signal), after, async (page) => {
      for (const e of page) if (!e.deleted) { live.add(e.id); lines.push(e); } else if (!matters || live.has(e.id) || matters(e.id)) lines.push(e);
      if (known && !matters && page.length === LIST_PAGE) matters = await known();
      return lines.length;
    });
    return { lines, last };
  }
  /** The slabs of every object that is there. */
  async listAllSlabs(signal?: AbortSignal): Promise<Array<{ id: string; slabs: SlabPart[] }>> {
    const there = new Map<string, SlabPart[]>();
    await this.pages((c) => this.listSlabs(c, signal), undefined, (page) => {
      for (const e of page) if (e.slabs) there.set(e.id, e.slabs); else there.delete(e.id);
      return there.size;
    });
    return [...there].map(([id, slabs]) => ({ id, slabs }));
  }
  /** Does the listing have a line for this object, be it that it was deleted? */
  async lists(id: string, signal?: AbortSignal): Promise<boolean> {
    let found = false;
    await this.pages((c) => this.list(c, signal), undefined, (page) => { found ||= page.some((e) => e.id === id); return 0; }, () => found);
    return found;
  }
  /**
   * Page by page, as long as it moves on. `take` answers how many lines are being kept. Whatever an indexer
   * answers, this comes to an end (SR5).
   */
  private async pages<T extends FeedCursor>(next: (after: FeedCursor | undefined) => Promise<T[]>, after: FeedCursor | undefined, take: (page: T[]) => number | Promise<number>, enough = () => false): Promise<T | undefined> {
    let end: T | undefined;
    for (let seen = 0; ; ) {
      const page = await next(after);
      seen += page.length;
      if ((await take(page)) > this.maxLines || seen > this.maxSeen) throw new PortError("unavailable", `the listing has more than ${this.maxLines} lines that count, or ${this.maxSeen} in all`);
      end = page[page.length - 1] ?? end;
      if (page.length < LIST_PAGE || enough()) return end;
      const last = page[page.length - 1];
      if (after && (last.at < after.at || (last.at === after.at && last.id === after.id))) throw new PortError("unavailable", "the listing does not move on");
      after = { at: last.at, id: last.id };
    }
  }
}

export interface CursorItem extends Partial<FeedCursor> {
  /** The whole listing has been taken in at least once. */
  complete: boolean;
  /** The latest time of the INDEXER seen in the feed. Ages are measured against this alone (D8.3). */
  newest: number;
}

export interface SyncOptions {
  settleMs?: number;
  /** A read finds the index older than this: look again first (D4.5 b). */
  maxAgeMs?: number;
  /**
   * Runs before the first look, and before the first one after a pause or a failure. Rejects if what is
   * behind the connection must not be taken in: the account was emptied, or is another one (D5.6).
   */
  guard?: () => Promise<void>;
}

export class Sync {
  readonly settleMs: number;
  private readonly maxAgeMs: number;
  private running?: { started: number; done: Promise<void> };
  private queued?: Promise<void>;
  /** Times by the monotonic clock. */
  private lastEnd?: number;
  private lastFailure?: number;
  private firstLook?: number;
  private twoLooks = false;
  private background?: Promise<void>;

  constructor(
    private readonly state: LocalState,
    readonly port: BoundedPort,
    private readonly crypto: CryptoImplementation,
    private readonly env: Env,
    /** Runs inside the transaction that takes a sync in. */
    private readonly onEvents: (tx: Tx, events: PreparedEvent[]) => Promise<void> = async () => {},
    /** Runs after each sync that brought something. */
    private readonly onChange: (keys: Set<string>) => void = () => {},
    private readonly options: SyncOptions = {}
  ) {
    this.settleMs = options.settleMs ?? SETTLE_MS;
    this.maxAgeMs = options.maxAgeMs ?? 2000;
  }

  /** Two looks far enough apart, and the last one not long ago: "it is not there" can be believed (D4.3 a, b). */
  get settled(): boolean {
    return this.twoLooks && this.lastEnd !== undefined && this.env.monotonic() - this.lastEnd <= LONG_PAUSE_MS && this.lastFailure === undefined;
  }
  /** The last attempt failed, or the system says that there is no connection. */
  get offline(): boolean {
    return !this.env.online() || (this.lastFailure !== undefined && this.env.monotonic() - this.lastFailure < OFFLINE_MS);
  }
  get lastSyncEnded(): number | undefined { return this.lastEnd; }

  /** A sync that BEGINS after this call. Callers at the same moment share one. */
  sync(signal?: AbortSignal): Promise<void> {
    if (!this.running) return awaitWithSignal(this.start(), signal, "read");
    this.queued ??= this.running.done.catch(() => {}).then(() => { this.queued = undefined; return this.start(); });
    return awaitWithSignal(this.queued, signal, "read");
  }
  /** One that is running already will do. */
  private join(): Promise<void> { return this.running?.done ?? this.start(); }

  private start(): Promise<void> {
    const started = this.env.monotonic();
    const done = this.run().then(
      () => {
        const pause = this.lastEnd === undefined ? Infinity : started - this.lastEnd;
        if (this.firstLook === undefined || pause > LONG_PAUSE_MS) { this.firstLook = this.env.monotonic(); this.twoLooks = false; }
        else if (started - this.firstLook >= this.settleMs) this.twoLooks = true;
        this.lastEnd = this.env.monotonic();
        this.lastFailure = undefined;
      },
      (e) => { this.lastFailure = this.env.monotonic(); throw e; }
    ).finally(() => { this.running = undefined; });
    done.catch(() => {});
    this.running = { started, done };
    return done;
  }

  /** The next sync asks the guard again. */
  distrust(): void { this.lastEnd = undefined; this.firstLook = undefined; this.twoLooks = false; }

  private async run(): Promise<void> {
    if (this.lastEnd === undefined || this.lastFailure !== undefined || this.env.monotonic() - this.lastEnd > LONG_PAUSE_MS) await this.options.guard?.();
    for (;;) {
      const from = await this.state.get<CursorItem>("meta", "cursor");
      const { lines: events, last } = await this.port.listAll(from?.id === undefined ? undefined : { at: from.at!, id: from.id }, undefined, async () => {
        const known = new Set((await Promise.all(["obj", "pin"].map((kind) => this.state.all(kind)))).flat().map(([id]) => id));
        const remembered = (await this.state.get<{ id: string }>("meta", "remembered"))?.id;
        return (id) => id === remembered || known.has(id);
      });
      const prepared: PreparedEvent[] = new Array(events.length);
      await inParallel(events, 16, async (e, i) => { prepared[i] = await prepareEvent(e, this.crypto); });
      const changed = new Set<string>();
      // All pages at once: nobody sees the middle of a sync (D4.3 e).
      const taken = await this.state.transact(async (tx) => {
        const now = await tx.get<CursorItem>("meta", "cursor");
        if (now?.id !== from?.id || now?.at !== from?.at) return false; // another tab was faster: these pages may be old news
        changed.clear();
        if (!last && now?.complete) return true;
        for (const e of prepared) { const pk = await applyEvent(tx, e, this.crypto); if (pk) changed.add(pk); }
        await this.onEvents(tx, prepared);
        tx.put("meta", "cursor", {
          ...(last ? { at: last.at, id: last.id } : now && { at: now.at, id: now.id }),
          complete: true,
          newest: Math.max(now?.newest ?? 0, last?.at ?? 0), // pages never go backwards
        } satisfies CursorItem);
        return true;
      });
      if (!taken) continue;
      if (changed.size) this.onChange(changed);
      return;
    }
  }

  /** Has the whole listing been taken in at least once on this device? */
  async complete(): Promise<boolean> { return (await this.state.get<CursorItem>("meta", "cursor"))?.complete === true; }

  /** Look until "it is not there" can be believed. */
  async settle(signal?: AbortSignal): Promise<void> {
    while (!this.settled) {
      await this.sync(signal);
      if (this.settled) return;
      const wait = this.firstLook! + this.settleMs - this.env.monotonic();
      if (wait > 0) await sleep(this.env, wait, signal);
    }
  }
  /** The same without waiting for it, so that a repeated question can be answered. */
  settleInBackground(): void {
    this.background ??= this.settle().catch(() => {}).finally(() => { this.background = undefined; });
  }

  /** Before a read: is the index fresh enough? An ordinary read waits a short time at most; `fresh` insists (D4.5). */
  async refresh(opts: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    if (opts.fresh) {
      try { await this.sync(opts.signal); } catch (e) {
        if (e instanceof S5AbortError) throw e;
        throw publicError(e);
      }
      return;
    }
    if (this.lastEnd !== undefined && this.env.monotonic() - this.lastEnd <= this.maxAgeMs) return;
    if (this.offline) return;
    const wait = new AbortController();
    try { await Promise.race([this.join().catch(() => {}), sleep(this.env, READ_WAITS_MS, wait.signal).catch(() => {})]); } finally { wait.abort(); }
    if (opts.signal?.aborted) throw new S5AbortError("read", opts.signal.reason);
  }
}
