/**
 * `S5Indexd`: opening, approval, and the calls of the app (D10). Everything is put together here.
 */
import type { CryptoImplementation } from "../api/crypto.js";
import { JSCryptoImplementation } from "../api/crypto/js.js";
import { approvalAddress, safeAddress } from "./addresses.js";
import type { FS5 } from "../fs/fs5.js";
import { S5AbortError, isS5AbortError } from "../identity/errors.js";
import { S5UserIdentity } from "../identity/identity.js";
import { AccountCheck } from "./account-check.js";
import { IndexdAPI } from "./api.js";
import { APPROVAL_VALID_MS, MiB, SETTLE_MS, UPLOAD_EVERY_METERED_MS, UPLOAD_EVERY_MIN_MS, UPLOAD_EVERY_MS } from "./assumed.js";
import { Blobs } from "./blobs.js";
import { AUTO_LEAST, compact } from "./compact.js";
import { sleep, systemEnv, type Env } from "./env.js";
import { PortError, S5IndexdApprovalError, S5IndexdEnvironmentError, S5IndexdUpdateRequiredError, S5IndexdWaitingChangesError, isPortError, isS5IndexdAccountEmptiedError, publicError } from "./errors.js";
import { facade, watchedFS5 } from "./facade.js";
import { Folders, Tab } from "./folders.js";
import { CleanupStopped, Collector, FLOOR_MIN_MS, FLOOR_MS } from "./gc.js";
import { indexedDbStorage } from "./local-store-idb.js";
import { LocalState, memoryStorage, type LocalStorage } from "./local-store.js";
import type { ApprovalRequest, IndexdApp, PortAccount, SiaConnector, SiaPort } from "./port.js";
import { localStateKey, recoveryPhrase } from "./phrase.js";
import { discardWhatIsHere, keepWhatIsHere, survey } from "./recover.js";
import { hex, unhex } from "./records.js";
import { connectorForSia } from "./sia-start.js";
import { Events, type IndexdEvent, type IndexdStatus } from "./status.js";
import { BoundedPort, Sync, type Link } from "./sync.js";
import { Uploader, type UploadClock } from "./uploader.js";

const DEFAULT_INDEXER = "https://sia.storage";
const CACHE_BYTES = 128 * MiB;
const WAITING_BYTES = 1024 * MiB;
const CLEAN_EVERY_MS = 24 * 3600_000;

export interface ConnectOptions {
  /** The user's S5 seed phrase. It stays on this device and is not stored. */
  seedPhrase: string;
  app: IndexdApp;
  /** Default `https://sia.storage`. */
  indexerUrl?: string;
  /** Where saves are kept until they are uploaded. Browser: IndexedDB. Node: required, `directoryStore(path)`. `"memory"`: for tests and short scripts. */
  storage?: LocalStorage | "memory";
  upload?: {
    /** While changes keep coming: time between two uploads (default and least 5 minutes). Each upload sends about 70 MiB or more. */
    everyMs?: number;
    /** The same on a metered connection (default 60 minutes, at least 5). */
    meteredEveryMs?: number;
  };
  /** The most file bytes that may wait on this device (default 1 GiB). Above it, saves are refused. */
  maxWaitingBytes?: number;
  /**
   * While changes are not uploaded, the browser asks before it closes the page (default `true`). Browsers do so only
   * if the user has done something in the page, and choose the words themselves.
   */
  warnBeforeClosing?: boolean;
  /** `false`: cleanup runs only when `maintain()` is called. */
  autoMaintain?: boolean;
  signal?: AbortSignal;
}
export interface ApprovalStep {
  /** The page on which the user approves the app. Open it from a click: browsers block other windows. */
  approvalUrl: string;
  expiresAt: Date;
}
export type ConnectResult =
  | { status: "connected"; s5: S5Indexd }
  | ({ status: "approval-required"; /** Resolves when the user has approved. */ approved(opts?: { signal?: AbortSignal }): Promise<S5Indexd> } & ApprovalStep);

export interface MaintainOptions {
  /** Stop after this time (default 30 s); the rest is done next time. */
  budgetMs?: number;
  signal?: AbortSignal;
  /** Nothing younger than this is deleted (default 24 h, at least 1 h). */
  floorMs?: number;
}
export interface MaintainResult {
  freedBytes: number;
  deletedObjects: number;
  compactedSlabs: number;
  /** Nothing was deleted, and why. */
  stopped?: { reason: "newer-release" | "folder-unreadable"; publicKey?: string };
  /** The time was up before everything was done. */
  incomplete: boolean;
}

/** What the tests replace. */
export interface Surroundings {
  env?: Env;
  crypto?: CryptoImplementation;
  connector?: (indexerUrl: string, app: IndexdApp) => Promise<SiaConnector>;
  settleMs?: number;
  cacheBytes?: number;
}

interface Door { appKey?: string; /** The device has seen the whole account once and has the root folder. */ ready?: 1 }

/** A new App ID: 64 hex characters. Make it ONCE, put it into the app's source, and never change it: another ID means other, empty storage. */
export function generateAppId(): string { return hex(globalThis.crypto.getRandomValues(new Uint8Array(32))); }

function checked(o: ConnectOptions) {
  const { app } = o;
  if (!app || !/^[0-9a-f]{64}$/.test(app.id ?? "")) throw new TypeError("app.id must be 64 lower-case hex characters. Make one with generateAppId(), once, and keep it.");
  if (/^(.)\1*$/.test(app.id)) throw new TypeError("app.id must be random. Make one with generateAppId(), once, and keep it.");
  for (const field of ["name", "description", "serviceUrl"] as const) if (typeof app[field] !== "string" || !app[field]) throw new TypeError(`app.${field} is required: the user sees it when approving.`);
  // Not repeated in the message: a wrong one may contain a password.
  const mustBeSafe = "must be an https address without a user name or password (http only for this machine, such as http://localhost:9982)";
  for (const field of ["serviceUrl", "logoUrl", "callbackUrl"] as const) if (app[field] !== undefined && !safeAddress(app[field])) throw new TypeError(`app.${field} ${mustBeSafe}.`);
  const everyMs = o.upload?.everyMs ?? UPLOAD_EVERY_MS;
  const meteredEveryMs = o.upload?.meteredEveryMs ?? Math.max(UPLOAD_EVERY_METERED_MS, everyMs);
  for (const [name, v] of Object.entries({ everyMs, meteredEveryMs })) if (!(v >= UPLOAD_EVERY_MIN_MS)) throw new RangeError(`upload.${name} must be at least ${UPLOAD_EVERY_MIN_MS} (5 minutes): each upload sends about 70 MiB or more.`);
  const maxWaitingBytes = o.maxWaitingBytes ?? WAITING_BYTES;
  if (!(maxWaitingBytes > 0)) throw new RangeError("maxWaitingBytes must be a positive number.");
  const url = safeAddress(o.indexerUrl ?? DEFAULT_INDEXER);
  if (!url) throw new TypeError(`indexerUrl ${mustBeSafe}.`);
  return { app: { ...app }, indexerUrl: url.href.replace(/\/$/, ""), everyMs, meteredEveryMs, maxWaitingBytes };
}

/** The connection to the indexer, made when it is first needed and shared by everything. */
/** Internal; exported for its test. */
export class Connection implements Link {
  private port?: SiaPort;
  private making?: Promise<SiaPort>;
  /** The App Key `port` belongs to, hex. */
  private key?: string;
  /** Another tab may have been approved anew since the key was read. */
  private doubted = true;
  /** Goes up with every approval: an attempt that began before counts for nothing. */
  private approvals = 0;
  /** `current`: the key all tabs of this device use now. */
  constructor(private readonly connector: () => Promise<SiaConnector>, private readonly current: () => Promise<string | undefined>, private readonly end: () => void = () => {}) {}

  /** The user has just approved: this port, with this key, from now on. */
  use(port: SiaPort, key: string): void {
    const old = this.port;
    this.approvals++;
    this.port = port;
    this.key = key;
    this.doubted = false;
    this.making = undefined;
    if (old !== port) old?.close?.();
  }
  /** Another tab was approved anew, or this one was refused: ask for the key again before the next request. */
  doubt(): void { this.doubted = true; }
  /** See `Link`. Several that are refused at once share the new one. */
  async renew(): Promise<void> {
    if (!this.making) { const old = this.port; this.port = undefined; this.doubted = true; old?.close?.(); }
    await this.get();
  }
  async get(): Promise<SiaPort> {
    if (this.port && !this.doubted) return this.port;
    return (this.making ??= this.make());
  }
  private async make(): Promise<SiaPort> {
    const before = this.approvals;
    const overtaken = () => this.approvals !== before;
    try {
      this.doubted = false;
      const key = await this.current();
      if (overtaken()) return this.port!;
      if (this.port && this.key === key) return this.port;
      const old = this.port;
      this.port = undefined;
      this.key = key;
      old?.close?.();
      const c = await this.connector();
      if (overtaken()) return this.port!;
      if (!key) throw new PortError("refused", "no key");
      const port = await c.connect(unhex(key));
      if (overtaken()) { port?.close?.(); return this.port!; }
      if (port) return (this.port = port);
      // The SDK only says "no". Asking for an approval tells a wrong clock from a withdrawn one (R2-21).
      await c.requestApproval();
      throw new PortError("withdrawn", "the indexer does not know this key");
    } catch (e) {
      if (overtaken() && this.port) return this.port;
      this.doubted = true;
      throw e;
    } finally {
      if (!overtaken()) this.making = undefined;
    }
  }
  close(): void { this.port?.close?.(); this.port = undefined; this.end(); }
}

export class S5Indexd {
  /** The file system. Saves are finished when they are on this device; `flush()` waits for the upload. */
  readonly fs: FS5;
  /** @internal */
  declare private readonly inside: Inside;
  private constructor(inside: Inside) {
    this.fs = inside.facade;
    // It holds keys. An app that logs this object must not log them (SR6).
    Object.defineProperty(this, "inside", { value: inside });
  }

  /** Open the user's storage. Never asks the indexer first if this device has been connected before. */
  static connect(options: ConnectOptions): Promise<ConnectResult> { return connectWith(options, {}); }
  /** @internal */
  static made(inside: Inside): S5Indexd { return new S5Indexd(inside); }

  status(): IndexdStatus { return this.inside.uploader.status(); }
  /** Paths with changes that are only on this device. */
  async waiting(): Promise<string[]> { this.inside.state.check(); return this.inside.uploader.waiting(); }
  /** Upload now; resolves when everything saved before this call is stored. Each call sends about 70 MiB or more. */
  async flush(opts: { signal?: AbortSignal } = {}): Promise<void> { this.inside.state.check(); await this.inside.uploader.flush(opts.signal); }
  /** What the user's plan has, and what is used. */
  async account(): Promise<PortAccount> { this.inside.state.check(); return this.inside.ask(() => this.inside.sync.port.account()); }
  /** Delete what nobody needs any more, and merge what is nearly empty. */
  async maintain(opts: MaintainOptions = {}): Promise<MaintainResult> { this.inside.state.check(); return this.inside.maintain(opts, false); }
  on(event: "status", listener: (e: IndexdEvent) => void): () => void {
    if (event !== "status") throw new TypeError(`Unknown event "${event}"`);
    const off = this.inside.events.on(listener);
    this.inside.listening();
    return off;
  }
  /** For browsers that cannot tell (Safari). `undefined`: ask the browser again. */
  setMetered(metered: boolean | undefined): void { this.inside.uploader.metered = metered; this.inside.uploader.schedule(); }
  /** After a withdrawn approval: a new link, as from `connect()`. */
  async requestApproval(opts: { signal?: AbortSignal } = {}): Promise<ApprovalStep & { approved(opts?: { signal?: AbortSignal }): Promise<void> }> {
    this.inside.state.check();
    return this.inside.approval(opts.signal);
  }
  /**
   * The storage was emptied: `upload` what this device still has, or `discard` it. Only after asking the
   * user. Answers the paths of files that are not on this device and are therefore lost here.
   */
  async resolveEmptiedAccount(what: "upload" | "discard"): Promise<string[]> { this.inside.state.check(); return this.inside.resolveEmptied(what); }
  /** Stop. Changes that wait stay on this device, encrypted; answers how many. */
  async close(): Promise<number> { return this.inside.close(); }
  /** Remove everything of this user from this device. Refuses while changes wait. */
  async signOut(opts: { discardWaiting?: boolean } = {}): Promise<void> { this.inside.state.check(); await this.inside.signOut(opts); }
}

/** @internal */
class Inside {
  readonly events = new Events();
  readonly sync: Sync;
  readonly blobs: Blobs;
  readonly folders: Folders;
  readonly uploader: Uploader;
  readonly facade: FS5;
  readonly raw: FS5;
  private readonly port: BoundedPort;
  private readonly indexerUrl: string;
  private readonly account: AccountCheck;
  private readonly collector: (floorMs: number) => Collector;
  private persistent?: boolean;
  private closed = false;

  constructor(
    readonly state: LocalState,
    readonly env: Env,
    private readonly crypto: CryptoImplementation,
    private readonly storage: LocalStorage,
    private readonly link: Connection,
    private readonly connector: () => Promise<SiaConnector>,
    private readonly phrase: () => string,
    root: { publicKey: string; encryptionKey: Uint8Array },
    identity: S5UserIdentity,
    name: string,
    options: ReturnType<typeof checked> & { settleMs: number; cacheBytes: number; autoMaintain: boolean; warnBeforeClosing: boolean }
  ) {
    const tab = new Tab(hex(env.random(8)));
    this.indexerUrl = options.indexerUrl;
    const port = (this.port = new BoundedPort(env, link));
    this.account = new AccountCheck(state, port, crypto, env, root.publicKey, options.settleMs, () => { this.blobs.frozen = true; void this.uploader.block("account-emptied").catch(() => {}); });
    this.sync = new Sync(state, port, crypto, env,
      async (tx, events) => { await this.account.noteEvents(tx, events); await this.folders.noteEvents(tx, events); },
      (keys) => this.uploader.onKeys(keys),
      { settleMs: options.settleMs, guard: () => this.account.check() });
    this.blobs = new Blobs(state, this.sync, crypto, env, tab.id, options.cacheBytes);
    const api = new IndexdAPI({ save: (e) => this.folders.save(e), view: (tx, pk) => this.folders.view(tx, pk) } as Folders, this.blobs, this.sync, tab, crypto);
    const { fs, keys } = watchedFS5(api, identity, tab);
    this.raw = fs;
    this.folders = new Folders(state, this.blobs, crypto, env, tab, keys, options.maxWaitingBytes);
    this.uploader = new Uploader(state, this.sync, this.blobs, this.folders, this.account, crypto, env, tab, this.events, name, options, options.maxWaitingBytes, () => ({ kind: storage.kind, ...(this.persistent !== undefined ? { persistent: this.persistent } : {}) }));
    this.facade = facade(fs, api, this.folders, this.blobs, tab, { check: () => state.check(), refresh: (o) => this.uploader.refresh(o), pause: (ms) => sleep(env, ms * (1 + env.random(1)[0] / 256)), full: (bytes) => this.makeRoom(port, bytes), quiet: () => this.blobs.forgetUnfinished(), saved: async () => { await this.uploader.reload(); this.uploader.schedule(); } });
    this.collector = (floorMs) => new Collector(this.blobs, crypto, env, floorMs, root);
    this.uploader.onDoor = () => { link.doubt(); this.sync.distrust(); };
    this.uploader.freeable = () => this.collector(FLOOR_MS).freeable();
    const daily = (c: UploadClock) => { const ago = c.cleaned === undefined ? Infinity : env.now() - c.cleaned; return ago < 0 ? 0 : Math.max(0, CLEAN_EVERY_MS - ago); };
    this.uploader.cleaner = {
      nextIn: (clock) => (options.autoMaintain ? daily(clock) : undefined),
      run: async () => options.autoMaintain && (await this.maintain({}, true)).stopped !== undefined,
      freed: async () => (await this.sync.port.account().catch(() => undefined))?.remainingBytes,
    };
  }

  /** The copies may be the last ones if the account is gone, so it is asked first (CK3). */
  private async makeRoom(port: BoundedPort, bytes: number): Promise<boolean> {
    if (this.blobs.frozen || !this.env.online()) return false;
    try { await port.account(); await this.account.check(); } catch { return false; }
    return (await this.blobs.giveRoom(bytes)) > 0;
  }
  ask<T>(work: () => Promise<T>): Promise<T> { return work().catch((e) => { throw publicError(e); }); }
  listening(): void { void this.uploader.reload().then(() => this.uploader.deliver()).catch(() => {}); }

  /** On a device that has not seen this account before: the root folder must be certain (D5.10). */
  async prepare(signal?: AbortSignal): Promise<void> {
    await this.ask(() => this.sync.settle(signal));
    await this.raw.ensureIdentityInitialized();
    await this.state.transact(async (tx) => tx.put("meta", "door", { ...(await tx.get<Door>("meta", "door")), ready: 1 } satisfies Door));
  }
  async start(): Promise<void> {
    this.storage.askToPersist?.();
    this.persistent = await this.storage.persistent?.().catch(() => undefined);
    const emptied = await this.account.emptied();
    this.blobs.frozen = emptied || (await this.state.get("meta", "withdrawn")) !== undefined; // later kept up to date by `Uploader.reload`
    await this.blobs.tidy();
    await this.uploader.start();
  }
  /** Behind `connect()`: what is new, and whether this app is still welcome. */
  async greet(): Promise<void> {
    try {
      await this.uploader.look();
      const b = await this.state.get<{ reason: string }>("meta", "blocked");
      if (b && ["approval-withdrawn", "access-refused", "clock", "offline", "indexer-unavailable"].includes(b.reason)) await this.uploader.unblock();
      if (((await this.state.get<string[]>("meta", "newer")) ?? []).length) await this.uploader.block("update-required");
      else if (b?.reason === "update-required") await this.uploader.unblock();
    } catch (e) {
      if (this.closed) return;
      if (isPortError(e, "withdrawn", "refused", "clock")) {
        if (e.kind === "withdrawn") this.blobs.frozen = true;
        await this.uploader.block(e.kind === "withdrawn" ? "approval-withdrawn" : e.kind === "clock" ? "clock" : "access-refused", e).catch(() => {});
      }
    } finally {
      if (!this.closed) this.uploader.schedule();
    }
  }

  // --- approval -------------------------------------------------------------------------------

  async approval(signal?: AbortSignal): Promise<ApprovalStep & { approved(opts?: { signal?: AbortSignal }): Promise<void> }> {
    let connector: SiaConnector;
    let request: ApprovalRequest;
    let link: string | undefined;
    const phrase = this.phrase();
    try {
      connector = await this.connector();
      try { await connector.checkPhrase(phrase); } catch { throw new S5IndexdApprovalError("key-mismatch"); }
      request = await connector.requestApproval(signal);
      link = approvalAddress(request.url, this.indexerUrl);
      if (!link) throw new PortError("unavailable", "the approval link of the indexer is not an https address");
    } catch (e) { throw publicError(e); }
    return {
      approvalUrl: link,
      expiresAt: new Date(this.env.now() + APPROVAL_VALID_MS),
      approved: async (opts = {}) => {
        const stop = opts.signal;
        const aborted = () => new S5IndexdApprovalError("aborted");
        if (stop?.aborted) throw aborted();
        let onAbort: () => void = () => {};
        const abort = new Promise<never>((_, reject) => { onAbort = () => reject(aborted()); stop?.addEventListener("abort", onAbort, { once: true }); });
        abort.catch(() => {});
        try {
          await Promise.race([abort, (async () => {
            const approved = await request.approved(stop);
            // While the data of an earlier approval is still being deleted, registering is refused, or it
            // succeeds and the first request is refused.
            let refusals: Parameters<typeof isPortError>[1][] = ["withdrawn", "refused"];
            try {
              const { port, appKey } = await approved.register(phrase);
              refusals = [...refusals, "forbidden"];
              await port.account(stop);
              await this.enter(port, appKey);
            } catch (e) {
              if (isPortError(e, ...refusals)) throw new S5IndexdApprovalError("removal-in-progress", e.text);
              throw e;
            }
          })()]);
        } catch (e) {
          throw isS5AbortError(e) ? aborted() : publicError(e);
        } finally { stop?.removeEventListener("abort", onAbort); }
      },
    };
  }
  /** Use this account from now on. */
  private async enter(port: SiaPort, appKey: Uint8Array): Promise<void> {
    const key = hex(appKey);
    const other = await this.state.transact(async (tx) => {
      const door = await tx.get<Door>("meta", "door");
      tx.put("meta", "door", { ...door, appKey: key } satisfies Door);
      // Approved with another Sia account: to this device that is an emptied one (D5.9).
      const isOther = door?.appKey !== undefined && door.appKey !== key && door.ready === 1;
      if (isOther) tx.put("meta", "emptied", { at: this.env.now() });
      return isOther;
    });
    this.link.use(port, key);
    this.sync.distrust();
    this.uploader.approvedAnew();
    if (other) { this.blobs.frozen = true; await this.uploader.block("account-emptied"); }
    else if ((await this.state.get<Door>("meta", "door"))?.ready) await this.greet();
  }
  async resolveEmptied(what: "upload" | "discard"): Promise<string[]> {
    if (what !== "upload" && what !== "discard") throw new TypeError(`resolveEmptiedAccount("upload") or ("discard")`);
    if (!(await this.account.emptied())) return [];
    const done = await this.uploader.exclusive(async () => {
      if (what === "upload") return keepWhatIsHere(this.folders);
      const { gone } = await survey(this.folders);
      await discardWhatIsHere(this.folders);
      return gone;
    });
    if (!done) throw publicError(new PortError("unavailable", "another tab is using the storage"));
    await this.state.transact(async (tx) => tx.delete("meta", "withdrawn"));
    this.blobs.frozen = false;
    this.sync.distrust();
    await this.uploader.reload();
    if (what === "discard") {
      await this.state.transact(async (tx) => { const d = await tx.get<Door>("meta", "door"); tx.put("meta", "door", { appKey: d?.appKey } as Door); });
      await this.prepare();
    }
    this.events.emit({ type: "upload-resumed" });
    this.uploader.schedule();
    return done;
  }

  // --- cleanup --------------------------------------------------------------------------------

  async maintain(o: MaintainOptions, auto: boolean): Promise<MaintainResult> {
    const floorMs = o.floorMs ?? FLOOR_MS;
    if (!(floorMs >= FLOOR_MIN_MS)) throw new RangeError("floorMs must be at least 3600000 (1 hour).");
    const result: MaintainResult = { freedBytes: 0, deletedObjects: 0, compactedSlabs: 0, incomplete: false };
    const until = this.env.monotonic() + (o.budgetMs ?? 30_000);
    const budget = {
      left: async () => {
        if (o.signal?.aborted) throw new S5AbortError("write", o.signal.reason);
        await this.state.get("meta", "clock"); // has a newer release taken over, or was this closed?
        this.state.check();
        if (this.env.monotonic() < until) return true;
        result.incomplete = true;
        return false;
      },
    };
    const work = async () => {
      if (await this.account.emptied()) return result; // this device may hold the last copies, and nothing there is ours to judge
      await this.sync.settle(o.signal);
      const { port } = this.sync;
      const before = await port.account();
      const collector = this.collector(floorMs);
      const { full } = this.uploader.status().storage;
      try {
        result.deletedObjects = await collector.sweep(budget);
        const freed = (await port.account()).usedBytes < before.usedBytes;
        const metered = this.uploader.metered ?? this.env.metered();
        // By itself it merges only when that is clearly worth a slab, or when nothing else makes room.
        if (!auto || !metered) result.compactedSlabs = await compact(this.blobs, collector, this.crypto, this.env, auto && !(full && !freed) ? AUTO_LEAST : 2, budget);
        await port.prune();
      } catch (e) {
        if (!(e instanceof CleanupStopped)) throw e;
        result.stopped = { reason: e.reason, ...(e.publicKey !== undefined ? { publicKey: e.publicKey } : {}) };
        this.events.emit({ type: "cleanup-stopped", ...result.stopped });
      }
      result.freedBytes = Math.max(0, before.usedBytes - (await port.account()).usedBytes);
      const now = await this.uploader.indexerTime();
      await this.state.transact(async (tx) => {
        const c = (await tx.get<UploadClock>("meta", "clock")) ?? {};
        tx.put("meta", "clock", { ...c, cleaned: this.env.now() });
        const freeing = (await tx.get<Array<{ bytes: number; from: number }>>("meta", "freeing")) ?? [];
        if (!result.stopped && !result.incomplete) tx.put("meta", "freeing", freeing.filter((f) => f.from > now - (result.freedBytes > 0 ? 0 : 10 * 60_000))); // found nothing yet: once more
      });
      if (this.uploader.status().storage.full) await this.uploader.measure();
      if (result.freedBytes > 0 && full) await this.uploader.roomAgain();
      else await this.uploader.reload();
      return result;
    };
    for (;;) {
      try {
        const done = await this.uploader.exclusive(work);
        if (done) return done;
      } catch (e) {
        throw publicError(e);
      }
      if (auto) return result; // another tab is at it
      await sleep(this.env, 500, o.signal, "write");
      if (!(await budget.left())) return result;
    }
  }

  // --- the end --------------------------------------------------------------------------------

  async close(): Promise<number> {
    if (this.closed) return 0;
    const waiting = await this.uploader.waiting().catch(() => []);
    this.closed = true;
    this.uploader.close();
    await this.state.close();
    this.port.close();
    this.link.close();
    return waiting.length;
  }
  async signOut({ discardWaiting }: { discardWaiting?: boolean }): Promise<void> {
    await this.uploader.reload();
    const status = this.uploader.status();
    const paths = await this.uploader.waiting();
    if (!discardWaiting) {
      if (paths.length) throw new S5IndexdWaitingChangesError(paths.length, status.waiting.bytes);
      if (this.blobs.frozen) {
        // The storage is gone, so everything here exists only here (R6-16).
        const { here } = await survey(this.folders);
        if (here) throw new S5IndexdWaitingChangesError(here, (await this.state.all<{ s: number }>("file")).reduce((n, [, f]) => n + f.s, 0));
      }
    }
    this.closed = true;
    this.uploader.signedOut();
    this.uploader.close();
    await this.state.destroy();
    this.port.close();
    this.link.close();
  }
}

/** @internal `connect()` with replaceable surroundings. */
export async function connectWith(options: ConnectOptions, around: Surroundings): Promise<ConnectResult> {
  const o = checked(options);
  if (options.signal?.aborted) throw new S5AbortError("read", options.signal.reason);
  const env = around.env ?? systemEnv();
  const crypto = around.crypto ?? new JSCryptoImplementation();
  const storage = options.storage === "memory" ? memoryStorage() : options.storage ?? (typeof (globalThis as any).indexedDB === "object" ? indexedDbStorage() : undefined);
  if (!storage) throw new S5IndexdEnvironmentError("no-local-storage");

  const identity = await S5UserIdentity.fromSeedPhrase(options.seedPhrase, crypto);
  const key = localStateKey(identity.portalAccountSeed, crypto);
  const name = `s5-indexd-${hex(crypto.hashBlake3Sync(new TextEncoder().encode(`${hex(key)}|${o.app.id}|${o.indexerUrl}`))).slice(0, 32)}`;

  // The SDK is loaded and the surroundings are checked once, before any request.
  let made: Promise<SiaConnector> | undefined;
  const connector = () => { made ??= (around.connector ?? connectorForSia)(o.indexerUrl, o.app); made.catch(() => { made = undefined; }); return made; };
  const end = () => void made?.then((c) => c.close?.()).catch(() => {});

  let inside: Inside | undefined;
  const store = await storage.open(name, (why) => {
    // The storage was taken away: by a newer release, or by signing out in another tab.
    if (why === "newer") { state?.stop(() => new S5IndexdUpdateRequiredError("newer-tab")); inside?.events.emit({ type: "upload-blocked", reason: "update-required", error: new S5IndexdUpdateRequiredError("newer-tab") }); }
    inside?.uploader.close();
  });
  let state: LocalState | undefined;
  try {
    state = await LocalState.open(store, key, crypto, env, () => {
      inside?.events.emit({ type: "upload-blocked", reason: "update-required", error: new S5IndexdUpdateRequiredError("newer-tab") });
      inside?.uploader.close();
    });
    state.useArea("a");
    const door = await state.get<Door>("meta", "door");
    const { get } = state;
    const link = new Connection(connector, async () => (await get.call(state, "meta", "door") as Door | undefined)?.appKey, end);
    if (!door?.ready) await connector(); // nothing can be done without the SDK

    inside = new Inside(state, env, crypto, storage, link, connector, () => recoveryPhrase(identity.portalAccountSeed, crypto), await rootKeys(identity, crypto), identity, name, {
      ...o, settleMs: around.settleMs ?? SETTLE_MS, cacheBytes: around.cacheBytes ?? CACHE_BYTES, autoMaintain: options.autoMaintain !== false, warnBeforeClosing: options.warnBeforeClosing !== false,
    });
    const it = inside;
    const s5 = S5Indexd.made(it);

    if (door?.ready) {
      await it.start();
      void it.greet();
      return { status: "connected", s5 };
    }
    const finish = async (signal?: AbortSignal) => { await it.prepare(signal); await it.start(); it.uploader.schedule(); return s5; };
    if (door?.appKey) {
      // Approved before, but the first look at the account was interrupted.
      try { return { status: "connected", s5: await finish(options.signal) }; } catch (e) {
        if (!(e instanceof S5IndexdApprovalError) && !isS5IndexdAccountEmptiedError(e)) throw e;
      }
    }
    const step = await it.approval(options.signal);
    return {
      status: "approval-required",
      approvalUrl: step.approvalUrl,
      expiresAt: step.expiresAt,
      approved: async (opts = {}) => {
        try { await step.approved(opts); return await finish(opts.signal); } catch (e) {
          await it.close(); // a request can be answered once; the app calls connect() again
          throw e;
        }
      },
    };
  } catch (e) {
    inside?.uploader.close();
    end();
    await (state ? state.close() : store.close()).catch(() => {});
    throw e;
  }
}

/** Address and key of the root folder, as FS5 makes them. */
async function rootKeys(identity: S5UserIdentity, crypto: CryptoImplementation): Promise<{ publicKey: string; encryptionKey: Uint8Array }> {
  const k = await watchedFS5({ crypto } as IndexdAPI, identity, new Tab("")).keys("");
  return { publicKey: hex(k.publicKey), encryptionKey: k.encryptionKey! };
}
