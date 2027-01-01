import { bytesToUtf8, utf8ToBytes } from "@noble/ciphers/utils";
import { portalAccountLogin } from "../account/login.js";
import { portalAccountRegister } from "../account/register.js";
import type { PortalAuthOptions } from "../account/portal-request.js";
import { S5Portal } from "../account/portal.js";
import { CryptoImplementation } from "../api/crypto.js";
import { DownloadBlobOptions, S5APIInterface, LocalRecords, UploadBlobOptions } from "../api/s5.js";
import { BlobIdentifier } from "../identifier/blob.js";
import { KeyValueStore } from "../kv/kv.js";
import { S5Node } from "../node/node.js";
import { RegistryEntry } from "../registry/entry.js";
import { StreamMessage } from "../stream/message.js";
import { areArraysEqual } from "../util/arrays.js";
import { abortable } from "../util/abortable.js";

/**
 * Portal request budgets. Every portal fetch is bounded: an unbounded one would let a
 * portal that accepts the connection and never responds park the call forever, which is
 * exactly the failure this release exists to remove — and the download fallback is the
 * escape hatch for a hung P2P download, so it must not be able to hang itself.
 */
const PORTAL_HEADERS_TIMEOUT_MS = 15000;
const PORTAL_BODY_TIMEOUT_MS = 120000;
const PORTAL_UPLOAD_TIMEOUT_MS = 120000;
/** How long a download waits for a peer while none is connected, before it asks the portals. */
const PEERLESS_WAIT_MS = 2000;
/** How long an address is searched for in all, and at least, after a portal had begun to send a file and broke off. */
const PEERS_MS = 10000;
const PEERS_AGAIN_MS = 4000;

/**
 * Multihash byte in the blob ID sent to a portal's `/s5/blob/<id>` (`5b 82 <mh> <digest> <size>`).
 * Until beta.57 this byte was whatever `S5Node.downloadBlobAsBytes` had just written into the
 * caller's buffer (it sets `hash[0] = 0x1f` in place before the P2P query), so the portal has
 * always received `0x1f`. Kept explicitly — the wire format is unchanged — while the portal's
 * own blob-ID parsing is being fixed. (Uploads return IDs with `0x1e`.)
 */
const PORTAL_BLOB_ID_MULTIHASH = 0x1f;

/** Defaults for the per-digest negative cache (see `downloadBlobAsBytes`). */
export interface BlobMissCacheOptions {
    /** Every configured portal answered its authoritative "not stored here" (default 120 s). */
    notFoundTtlMs?: number;
    /** Anything else — timeouts, errors, a 404 without the signal (default 30 s). */
    unavailableTtlMs?: number;
    /** LRU bound (default 1000 digests). */
    maxEntries?: number;
}

/** What asking the portals for one file has come to. `stopped`: ended by us, a peer was faster. */
interface PortalDownloads {
    attempts: PortalAttempt[];
    notFound: boolean;
    bytes?: Uint8Array;
    stopped?: boolean;
    busyRetryAfterMs?: number;
}

interface BlobMiss {
    until: number;
    notFound: boolean;
    cid: string;
    attempts: PortalAttempt[];
}

/** Cache key for a blob: its 32-byte digest, independent of the multihash prefix byte. */
function digestKey(hash: Uint8Array): string {
    return bytesToHex(hash.length === 33 ? hash.subarray(1) : hash);
}
import { base64UrlNoPaddingDecode, base64UrlNoPaddingEncode } from "../util/base64.js";
import { HiddenJSONResponse, TrustedHiddenDBProvider } from "./hidden_db.js";
import { S5UserIdentity } from "./identity.js";
import { MULTIHASH_BLAKE3 } from "../constants.js";
import { concatBytes, bytesToHex } from "@noble/hashes/utils";
import { dbg, dbgError, debug } from "../util/debug.js";
import {
    S5PortalError,
    PortalAttempt,
    S5BlobUnavailableError,
    S5BlobNotFoundError,
    S5StorageServicesUnavailableError,
    isS5StorageServicesUnavailableError,
    isS5HiddenDataUnavailableError,
    isS5PortalError,
    isS5AbortError,
    networkErrorCause,
} from "./errors.js";
import { isS5RegistryUnavailableError } from "../node/errors.js";
import { decryptMutableBytes, encryptMutableBytes } from "../encryption/mutable.js";
import { deriveHashInt } from "../util/derive_hash.js";
import { AsyncMutex } from "../util/async-mutex.js";
import { S5AbortError } from "./errors.js";
import { abortableSleep, awaitWithSignal, linkAbort, throwIfAborted } from "../util/abort.js";
import {
    PortalRetryOptions,
    ResolvedPortalRetry,
    backoffDelay,
    classifyStatus,
    parseRetryAfter,
    portalCooldownRemaining,
    portalRequestBegins,
    recordPortalAbort,
    recordPortalBusy,
    recordPortalSuccess,
    recordPortalTransient,
    recordPortalUploadFailure,
    resolvePortalRetry,
} from "./portal-policy.js";

const portalUploadEndpoint = 'upload';

const hiddenStorageServiceAccountsPath = 'accounts.json';

// Blob cache entry with timestamp for TTL
interface BlobCacheEntry {
    data: Uint8Array;
    timestamp: number;
}

// Blob cache TTL: 5 minutes - blobs are immutable so cache is safe
const BLOB_CACHE_TTL_MS = 300000;

export type StorageServicesState = 'loading' | 'loaded' | 'absent' | 'unavailable' | 'closed';

/** State of the portal-account record. `error` is set while `state === 'unavailable'`. */
export interface StorageServicesStatus {
    state: StorageServicesState;
    error?: S5StorageServicesUnavailableError;
}

export interface StorageServicesOptions {
    /** Reject at startup instead of starting degraded (default false). */
    strict?: boolean;
    /** First background reload delay (default 5000 ms; grows exponentially with jitter). */
    reloadBaseDelayMs?: number;
    /** Longest wait between background reloads (default 300000 ms); it keeps retrying at this. */
    reloadMaxDelayMs?: number;
    /** Unit delay between re-reads that confirm an empty registry answer (default 150 ms). */
    absenceConfirmDelayMs?: number;
}

interface PendingAccount {
    id: string;
    host: string;
    url: string;
    seed: string;
    createdAt: string;
    state: 'registering' | 'registered';
}

const PENDING_ACCOUNTS_KEY_TWEAK = 0x70;
const LOCAL_RECORDS_KEY_TWEAK = 0x71;
const LOCAL_RECORDS_NAME_TWEAK = 0x72;

function emptyAccounts(): any {
    return { 'accounts': {}, 'active': [] as string[], 'uploadOrder': { 'default': [] as string[] } };
}

/** `User already has an account on this service!` — text kept byte-stable; typed via `code`. */
function accountExistsError(): Error {
    return Object.assign(new Error('User already has an account on this service!'), { code: 'S5_PORTAL_ACCOUNT_EXISTS' });
}

/** A failure that means "cannot read/use the record right now" (degrade), not a hard error. */
function isTransientAccountFailure(e: unknown): boolean {
    return isS5HiddenDataUnavailableError(e)
        || isS5RegistryUnavailableError(e)
        || isS5StorageServicesUnavailableError(e)
        || (isS5PortalError(e) && e.retryable);
}

function toStorageServicesError(e: unknown): S5StorageServicesUnavailableError {
    if (isS5StorageServicesUnavailableError(e)) return e;
    return new S5StorageServicesUnavailableError(undefined, {
        cause: e,
        retryAfterMs: (e as { retryAfterMs?: number })?.retryAfterMs,
    });
}

export class S5APIWithIdentity implements S5APIInterface {
    private readonly node: S5Node;
    private readonly identity: S5UserIdentity;
    private readonly authStore: KeyValueStore;

    private accountsRes: HiddenJSONResponse | undefined;
    private accounts: any = {};
    private accountConfigs: { [key: string]: S5Portal } = {};

    private readonly hiddenDB: TrustedHiddenDBProvider;
    private httpClientCache: { fetch: any, FormData: any } | null = null;

    // In-memory blob cache for read-your-writes consistency
    // Prevents 404s when P2P network hasn't propagated new blob URLs yet
    private blobCache: Map<string, BlobCacheEntry> = new Map();

    /** Retry / cool-down policy for portal requests (see portal-policy.ts). */
    private readonly portalRetry: ResolvedPortalRetry;

    /** Recent blob misses by digest — remembered so a missing blob is not re-fetched on every read. */
    private readonly blobMisses = new Map<string, BlobMiss>();
    private readonly blobMissOptions: Required<BlobMissCacheOptions>;

    // --- Account record ("storage services") state, beta.57 -------------------------------------
    private ssState: StorageServicesState = 'loading';
    private ssError: S5StorageServicesUnavailableError | undefined;
    private readonly ssListeners = new Set<(status: StorageServicesStatus) => void>();
    private ssInFlight: Promise<StorageServicesStatus> | undefined;
    private ssReloadTimer: ReturnType<typeof setTimeout> | undefined;
    private ssReloadAttempt = 0;
    private readonly ssOptions: Required<Omit<StorageServicesOptions, 'strict'>> & { strict: boolean };
    /** Portals used for unauthenticated reads before (or besides) the logged-in accounts. */
    private readonly portalHints = new Map<string, S5Portal>();
    private closed = false;
    /** Account ids the saved record is known to hold (as read, or as last saved by us). */
    private persistedAccountIds = new Set<string>();
    /** Serialises account writes (register / store credentials) within this instance. */
    private readonly accountWriteLock = new AsyncMutex();

    constructor(
        node: S5Node,
        identity: S5UserIdentity,
        authStore: KeyValueStore,
        options?: {
            portalRetry?: PortalRetryOptions;
            blobMissCache?: BlobMissCacheOptions;
            storageServices?: StorageServicesOptions;
            /** Portal URLs to read public blobs (e.g. the account record) from before login. */
            portalHints?: string[];
            /** HTTP client for portal requests (defaults: undici in Node, the browser's fetch). */
            httpClient?: { fetch: any; FormData: any };
        },
    ) {
        if (options?.httpClient) this.httpClientCache = options.httpClient;
        this.node = node;
        this.identity = identity;
        this.authStore = authStore;
        this.portalRetry = resolvePortalRetry(options?.portalRetry);
        this.blobMissOptions = {
            notFoundTtlMs: options?.blobMissCache?.notFoundTtlMs ?? 120000,
            unavailableTtlMs: options?.blobMissCache?.unavailableTtlMs ?? 30000,
            maxEntries: options?.blobMissCache?.maxEntries ?? 1000,
        };
        this.ssOptions = {
            strict: options?.storageServices?.strict ?? false,
            reloadBaseDelayMs: options?.storageServices?.reloadBaseDelayMs ?? 5000,
            reloadMaxDelayMs: options?.storageServices?.reloadMaxDelayMs ?? 300000,
            absenceConfirmDelayMs: options?.storageServices?.absenceConfirmDelayMs ?? 150,
        };
        for (const url of options?.portalHints ?? []) this.addPortalHint(url);
        this.hiddenDB = new TrustedHiddenDBProvider(identity.hiddenDBKey, this);
        debug.api(' S5APIWithIdentity initialized (beta.36 with z-prefix CID fallback)');
    }

    /**
     * Get blob from in-memory cache if present and not expired
     */
    private getBlobFromCache(hashKey: string): Uint8Array | undefined {
        const cached = this.blobCache.get(hashKey);
        if (cached && (Date.now() - cached.timestamp) < BLOB_CACHE_TTL_MS) {
            debug.cache(` Cache hit for ${hashKey.slice(0, 16)}..., size=${cached.data.length}`);
            return cached.data;
        }
        return undefined;
    }

    /**
     * Store blob in in-memory cache
     */
    private setBlobInCache(hashKey: string, data: Uint8Array): void {
        debug.cache(` Cache set for ${hashKey.slice(0, 16)}..., size=${data.length}`);
        this.blobCache.set(hashKey, {
            data,
            timestamp: Date.now()
        });

        // Cleanup old entries periodically (every 50 writes)
        if (this.blobCache.size > 50) {
            this.cleanupBlobCache();
        }
    }

    /**
     * Remove expired entries from the blob cache
     */
    private cleanupBlobCache(): void {
        const now = Date.now();
        for (const [key, cached] of this.blobCache) {
            if (now - cached.timestamp >= BLOB_CACHE_TTL_MS) {
                this.blobCache.delete(key);
            }
        }
    }

    /**
     * Get HTTP client with environment-specific fetch and FormData.
     * Uses undici in Node.js (proven to work with S5 portals) and native APIs in browser.
     */
    /** Options for portal login/register: the same HTTP client and cool-down policy as uploads. */
    private async portalAuthOptions(): Promise<PortalAuthOptions> {
        const { fetch } = await this.getHttpClient();
        return { fetch, portalRetry: this.portalRetry };
    }

    private async getHttpClient() {
        if (this.httpClientCache) return this.httpClientCache;

        if (typeof window === 'undefined') {
            // Node.js environment - use undici for S5 portal compatibility
            const undici = await import('undici');
            this.httpClientCache = {
                fetch: undici.fetch,
                FormData: undici.FormData
            };
        } else {
            // Browser environment - use native web APIs (webpack/bundler compatible)
            this.httpClientCache = {
                fetch: globalThis.fetch,
                FormData: globalThis.FormData
            };
        }

        return this.httpClientCache;
    }

    async ensureInitialized(): Promise<void> {
        dbg('IDENTITY', 'ensureInitialized', 'ENTER');
        await this.node.ensureInitialized();
        await this.initStorageServices();
        dbg('IDENTITY', 'ensureInitialized', 'SUCCESS');
    }

    // ===== The account record ("storage services") =====================================
    //
    // An existing record that cannot be read right now (blob unavailable, no peer to ask, the
    // portal too busy to log in) puts this instance into a DEGRADED state instead of being read
    // as "no accounts": startup still succeeds, every account write refuses with
    // `S5StorageServicesUnavailableError`, and a background reload (exponential back-off with
    // jitter, honouring Retry-After, at most `reloadMaxDelayMs` between tries — it keeps going
    // until loaded or closed) brings it back. Reading "no accounts" here is what registered a
    // new portal account on every sign-in during the 2026-10-02 503s (69 → 2,497 accounts).

    /** Current state of the account record, with the typed error while it is unavailable. */
    get storageServicesStatus(): StorageServicesStatus {
        return this.ssError ? { state: this.ssState, error: this.ssError } : { state: this.ssState };
    }

    /** Called on every state change (e.g. entering / leaving degraded mode). Returns unsubscribe. */
    onStorageServicesStatusChange(callback: (status: StorageServicesStatus) => void): () => void {
        this.ssListeners.add(callback);
        return () => { this.ssListeners.delete(callback); };
    }

    /**
     * Read the account record and log in to its portals. Resolves in the degraded state when the
     * record exists but cannot be read (or rejects with the typed error when `strict`). Other
     * failures (e.g. a portal rejecting a login) reject as before.
     */
    async initStorageServices(opts?: { strict?: boolean; signal?: AbortSignal }): Promise<void> {
        this.assertOpen();
        // The read is shared; an abort only ends this caller's wait.
        const status = await awaitWithSignal(this.loadStorageServicesOnce(false), opts?.signal, 'read');
        if (status.state === 'unavailable' && (opts?.strict ?? this.ssOptions.strict)) {
            throw status.error;
        }
    }

    /** Retry reading the account record now; joins an attempt already in flight. */
    async reloadStorageServices(opts?: { signal?: AbortSignal }): Promise<StorageServicesStatus> {
        this.assertOpen();
        // Shared with any other caller: an abort only ends THIS caller's wait.
        return awaitWithSignal(this.loadStorageServicesOnce(false), opts?.signal, 'read');
    }

    /**
     * Escape hatch for a record whose blob is genuinely gone: write an EMPTY record at
     * `revision + 1` — only when every portal asked answered its authoritative "not stored"
     * (`reason: 'unconfirmed'` otherwise, writing nothing: unreadable from here may be another
     * device's healthy record). Lossy by nature (the old account seeds were already unreadable).
     * Needs a portal that can take an upload (e.g. via `setPortalAuth`). Never automatic.
     */
    async repairStorageServices(): Promise<{ repaired: boolean; reason?: 'loadable' | 'absent' | 'unconfirmed' }> {
        this.assertOpen();
        let res: HiddenJSONResponse;
        try {
            res = await this.hiddenDB.getJSON(hiddenStorageServiceAccountsPath, {
                bypassCache: true,
                absenceConfirmDelayMs: this.ssOptions.absenceConfirmDelayMs,
            });
        } catch (e) {
            if (!isS5HiddenDataUnavailableError(e)) throw e;
            if (!e.notFound || e.revision === undefined) {
                return { repaired: false, reason: 'unconfirmed' };
            }
            const empty = emptyAccounts();
            await this.hiddenDB.setJSON(hiddenStorageServiceAccountsPath, empty, e.revision + 1);
            this.accountsRes = { revision: e.revision + 1, data: empty };
            this.accounts = empty;
            this.setStorageServicesState('loaded');
            await this.loadStorageServicesOnce(false);
            return { repaired: true };
        }
        if (res.data === undefined) return { repaired: false, reason: 'absent' };
        await this.loadStorageServicesOnce(false);
        return { repaired: false, reason: 'loadable' };
    }

    /** Stop background work for good: the reload loop, status events, further account calls. */
    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.stopStorageServicesReload();
        this.setStorageServicesState('closed');
        this.ssListeners.clear();
    }

    private assertOpen(): void {
        if (this.closed) {
            throw Object.assign(new Error('This S5 instance is closed'), { code: 'S5_CLOSED' });
        }
    }

    private addPortalHint(url: string): void {
        try {
            const uri = new URL(url);
            const host = uri.hostname + (uri.port ? `:${uri.port}` : '');
            if (!this.portalHints.has(host)) {
                this.portalHints.set(host, new S5Portal(uri.protocol.replace(':', ''), host, {}));
            }
        } catch {
            /* not a URL: ignore */
        }
    }

    /** One load attempt, shared by every concurrent caller (one network read for all of them). */
    private loadStorageServicesOnce(background: boolean): Promise<StorageServicesStatus> {
        if (this.ssInFlight) return this.ssInFlight;
        const attempt = (async (): Promise<StorageServicesStatus> => {
            try {
                await this.readStorageServices();
                if (this.closed) return this.storageServicesStatus;
                this.stopStorageServicesReload();
                this.setStorageServicesState(this.accountsRes?.data !== undefined ? 'loaded' : 'absent');
            } catch (e) {
                if (this.closed) return this.storageServicesStatus;
                if (!background && !isTransientAccountFailure(e)) throw e;
                this.setStorageServicesState('unavailable', toStorageServicesError(e));
                this.scheduleStorageServicesReload(e);
            }
            return this.storageServicesStatus;
        })();
        this.ssInFlight = attempt;
        attempt.then(
            () => { if (this.ssInFlight === attempt) this.ssInFlight = undefined; },
            () => { if (this.ssInFlight === attempt) this.ssInFlight = undefined; },
        );
        return attempt;
    }

    private scheduleStorageServicesReload(cause: unknown): void {
        if (this.closed || this.ssReloadTimer !== undefined) return;
        this.ssReloadAttempt += 1;
        const { reloadBaseDelayMs: base, reloadMaxDelayMs: max } = this.ssOptions;
        const step = Math.min(max, base * 2 ** (this.ssReloadAttempt - 1));
        const jittered = step / 2 + this.portalRetry.random() * (step / 2);
        const retryAfter = Math.min(max, (cause as { retryAfterMs?: number })?.retryAfterMs ?? 0);
        const delay = Math.max(jittered, retryAfter);
        debug.api(' storage services: reload scheduled', { attempt: this.ssReloadAttempt, delay });
        this.ssReloadTimer = setTimeout(() => {
            this.ssReloadTimer = undefined;
            void this.loadStorageServicesOnce(true);
        }, delay);
        (this.ssReloadTimer as { unref?: () => void }).unref?.();
    }

    private stopStorageServicesReload(): void {
        if (this.ssReloadTimer !== undefined) clearTimeout(this.ssReloadTimer);
        this.ssReloadTimer = undefined;
        this.ssReloadAttempt = 0;
    }

    private setStorageServicesState(state: StorageServicesState, error?: S5StorageServicesUnavailableError): void {
        const previous = this.ssState;
        this.ssState = state;
        this.ssError = state === 'unavailable' ? error : undefined;
        if (previous === state) return;
        // Once on entering and once on leaving degraded mode — never per retry.
        if (state === 'unavailable') {
            console.warn('[s5.js] Portal account record unavailable: account changes are paused and it is being re-read in the background.');
        } else if (previous === 'unavailable' && state !== 'closed') {
            console.info('[s5.js] Portal account record readable again: account changes resumed.');
        }
        const status = this.storageServicesStatus;
        for (const listener of this.ssListeners) {
            try { listener(status); } catch { /* a listener must not break the others */ }
        }
    }

    /** Read the record, merge pending accounts, log in to every active portal. */
    private async readStorageServices(): Promise<void> {
        dbg('IDENTITY', 'initStorageServices', 'ENTER');
        const res = await this.hiddenDB.getJSON(hiddenStorageServiceAccountsPath, {
            absenceConfirmDelayMs: this.ssOptions.absenceConfirmDelayMs,
        });
        this.accountsRes = res;
        this.accounts = res.data ?? emptyAccounts();
        this.persistedAccountIds = new Set(Object.keys(this.accounts['accounts'] ?? {}));
        dbg('IDENTITY', 'initStorageServices', 'Accounts loaded', {
            activeCount: this.accounts['active']?.length || 0,
            revision: res.revision,
        });

        // Accounts registered (or stored) whose record save never landed: merge and re-save.
        const pending = await this.readPendingAccounts();
        let merged = false;
        for (const p of pending) {
            if (this.accounts['accounts'][p.id]) continue;
            if (p.state !== 'registered') continue;
            this.addAccountToRecord(p.id, p.url, p.seed, p.createdAt);
            merged = true;
        }

        for (const id of this.accounts['active']) {
            if (!Object.hasOwn(this.accountConfigs, id)) {
                await this.setupAccount(id);
            }
        }

        if (merged) {
            try {
                await this.writeStorageServices();
            } catch (e) {
                // Kept pending; the next successful read tries again.
                dbgError('IDENTITY', 'initStorageServices', 'Re-saving pending accounts failed', e);
            }
        }
        await this.prunePendingAccounts();
        dbg('IDENTITY', 'initStorageServices', 'SUCCESS');
    }

    async setupAccount(id: string): Promise<void> {
        dbg('IDENTITY', 'setupAccount', 'ENTER', { id });

        const config = this.accounts['accounts'][id]!;
        const uri = new URL(config['url']);
        dbg('IDENTITY', 'setupAccount', 'Account config', { url: config['url'] });

        const authTokenKey = this.getAuthTokenKey(id);

        if (!(await this.authStore.contains(authTokenKey))) {
            dbg('IDENTITY', 'setupAccount', 'No cached auth token, logging in...');
            // TODO Check if the auth token is valid/expired
            try {
                const portal: S5Portal = new S5Portal(
                    uri.protocol.replace(':', ''),
                    uri.hostname + (uri.port ? `:${uri.port}` : ''),
                    {},
                );
                const seed = base64UrlNoPaddingDecode(
                    config['seed']
                );

                dbg('IDENTITY', 'setupAccount', 'Calling portalAccountLogin...');
                const authToken = await portalAccountLogin(
                    portal,
                    this.identity,
                    seed,
                    's5.js',
                    this.node.crypto,
                    await this.portalAuthOptions(),
                );
                await this.authStore.put(authTokenKey, utf8ToBytes(authToken));
                dbg('IDENTITY', 'setupAccount', 'Auth token saved');
            } catch (e: any) {
                dbgError('IDENTITY', 'setupAccount', 'Login failed', e);
                throw e;
            }
        } else {
            dbg('IDENTITY', 'setupAccount', 'Using cached auth token');
        }

        const authToken = bytesToUtf8((await this.authStore.get(authTokenKey))!);

        const portalConfig = new S5Portal(uri.protocol.replace(':', ''),
            uri.hostname + (uri.port ? `:${uri.port}` : ''),
            {
                'Authorization': `Bearer ${authToken}`,
            },);

        this.accountConfigs[id] = portalConfig;
        dbg('IDENTITY', 'setupAccount', 'SUCCESS', { id, host: portalConfig.host });

        // TODO this.connectToPortalNodes(portalConfig);
    }

    /**
     * Save the account record. Refuses while the record is unreadable (it would overwrite it with
     * this instance's partial view); a revision conflict re-reads and merges, and a re-read that
     * fails throws instead of writing local-only state.
     */
    async saveStorageServices(): Promise<void> {
        this.assertOpen();
        if (this.ssState === 'unavailable') {
            throw this.ssError ?? new S5StorageServicesUnavailableError();
        }
        await this.writeStorageServices();
    }

    private async writeStorageServices(): Promise<void> {
        dbg('IDENTITY', 'saveStorageServices', 'ENTER');
        const maxRetries = 3;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            const revisionToUse = (this.accountsRes?.revision ?? 0) + 1;
            dbg('REVISION', 'saveStorageServices', `Attempt ${attempt}/${maxRetries}`, {
                currentRevision: this.accountsRes?.revision ?? 'none',
                willUseRevision: revisionToUse
            });

            try {
                await this.hiddenDB.setJSON(
                    hiddenStorageServiceAccountsPath,
                    this.accounts,
                    revisionToUse
                );
                this.accountsRes = { revision: revisionToUse, data: this.accounts };
                this.persistedAccountIds = new Set(Object.keys(this.accounts['accounts'] ?? {}));
                dbg('IDENTITY', 'saveStorageServices', 'SUCCESS');
                return;
            } catch (e: any) {
                const message = e?.message?.toLowerCase() || '';
                const isRevisionError = message.includes('revision') && message.includes('low');
                dbgError('IDENTITY', 'saveStorageServices', `Error on attempt ${attempt}`, {
                    error: e?.message,
                    isRevisionError,
                    attemptedRevision: revisionToUse
                });

                if (isRevisionError && attempt < maxRetries) {
                    // Another device saved first: re-read, merge our changes onto theirs.
                    let res: HiddenJSONResponse;
                    try {
                        res = await this.hiddenDB.getJSON(hiddenStorageServiceAccountsPath, {
                            absenceConfirmDelayMs: this.ssOptions.absenceConfirmDelayMs,
                        });
                    } catch (readError) {
                        if (isTransientAccountFailure(readError)) throw toStorageServicesError(readError);
                        throw readError;
                    }
                    this.accountsRes = res;
                    if (res.data) {
                        this.accounts = {
                            ...res.data,
                            accounts: { ...res.data.accounts, ...this.accounts.accounts },
                            active: [...new Set([...(res.data.active || []), ...this.accounts.active])],
                            uploadOrder: {
                                ...(res.data.uploadOrder || {}),
                                default: [...new Set([...(res.data.uploadOrder?.default || []), ...(this.accounts.uploadOrder?.default || [])])],
                            },
                        };
                    }
                    await new Promise(r => setTimeout(r, 50 * attempt));
                    continue;
                }
                dbgError('IDENTITY', 'saveStorageServices', 'FAILED - max retries exceeded or non-revision error');
                throw e;
            }
        }
    }

    /**
     * Register a new account on the portal at `url`.
     *
     * Never on a guess (beta.57): refuses with `S5StorageServicesUnavailableError` while the
     * account record cannot be read; refuses with `User already has an account on this service!`
     * (`code: 'S5_PORTAL_ACCOUNT_EXISTS'`) when the RECORD already holds an account for the host —
     * even if its login failed this session. Idempotent across failures: the new account is
     * persisted (encrypted, per identity) as *pending* before the register request is sent, so a
     * retry reuses its seed — logging in if the earlier request did reach the portal — and never
     * creates a second account.
     */
    async registerAccount(url: string, inviteCode?: string, opts?: { signal?: AbortSignal }): Promise<void> {
        this.assertOpen();
        throwIfAborted(opts?.signal, 'write');
        const release = await this.accountWriteLock.acquire('accounts');
        try {
            await this.registerAccountLocked(url, inviteCode, opts);
        } finally {
            release();
        }
    }

    private async registerAccountLocked(url: string, inviteCode?: string, opts?: { signal?: AbortSignal }): Promise<void> {
        const signal = opts?.signal;
        throwIfAborted(signal, 'write');
        this.addPortalHint(url);
        const uri = new URL(url);
        // A registration of ours that an earlier call could not finish (its save failed)?
        const resumable = (await this.readPendingAccounts()).find(p => p.host === uri.host);
        const status = await awaitWithSignal(this.loadStorageServicesOnce(false), signal, 'write');
        if (status.state === 'unavailable') throw status.error;
        if (resumable?.state === 'registered' && this.persistedAccountIds.has(resumable.id)) {
            // Reading the record merged and SAVED it: that registration is now complete.
            return;
        }

        const pending = (await this.readPendingAccounts()).find(p => p.host === uri.host);
        // A session-only portal (setPortalAuth) is not an account: it does not block registering.
        const existing = this.recordAccountIdForHost(uri.host, false);
        if (existing !== undefined && !(pending && pending.id === existing)) {
            throw accountExistsError();
        }

        const portalConfig = new S5Portal(
            uri.protocol.replace(':', ''),
            uri.hostname + (uri.port ? `:${uri.port}` : ''),
            {},
        );

        let entry: PendingAccount;
        if (pending) {
            entry = pending;
        } else {
            const seed = this.crypto.generateSecureRandomBytes(32);
            entry = {
                id: `${uri.host}:${base64UrlNoPaddingEncode(seed.slice(0, 12))}`,
                host: uri.host,
                url: `${uri.protocol}//${uri.host}`,
                seed: base64UrlNoPaddingEncode(seed),
                createdAt: new Date().toISOString(),
                state: 'registering',
            };
            // Persisted BEFORE the request: if the response is lost, the retry reuses this seed.
            await this.writePendingAccount(entry);
        }

        if (entry.state === 'registering') {
            const seed = base64UrlNoPaddingDecode(entry.seed);
            const options = { ...(await this.portalAuthOptions()), signal };
            let authToken: string | undefined;
            if (pending) {
                // An earlier attempt may have reached the portal: the same seed logs in to it.
                try {
                    authToken = await portalAccountLogin(portalConfig, this.identity, seed, 's5.js', this.node.crypto, options);
                } catch (e) {
                    if (!(isS5PortalError(e) && e.reason === 'rejected')) throw e;
                }
            }
            authToken ??= await portalAccountRegister(
                portalConfig,
                this.identity,
                seed,
                's5.js',
                this.node.crypto,
                inviteCode,
                options,
            );
            await this.authStore.put(this.getAuthTokenKey(entry.id), new TextEncoder().encode(authToken));
            entry = { ...entry, state: 'registered' };
            await this.writePendingAccount(entry);
        }

        // Abort is honoured up to here; the pending record makes everything after resumable.
        throwIfAborted(signal, 'write');
        this.addAccountToRecord(entry.id, entry.url, entry.seed, entry.createdAt);
        await this.setupAccount(entry.id);
        await this.saveStorageServices();
        await this.removePendingAccount(entry.id);

        // TODO updateQuota();
    }

    /**
     * The entries of the device's storage that belong to this identity besides the identity itself:
     * the login token of every account known here, and the accounts waiting to be saved.
     */
    deviceKeys(): Uint8Array[] {
        return [
            ...Object.keys(this.accountConfigs).map((id) => this.getAuthTokenKey(id)),
            utf8ToBytes(this.pendingAccountsKey()),
        ];
    }

    getAuthTokenKey(id: string): Uint8Array {
        return utf8ToBytes(`identity_main_account_${id}_auth_token`);
    }

    /**
     * Store portal credentials after successful backend-mediated registration.
     * Refuses while the account record cannot be read (see `registerAccount`); the account is
     * persisted as pending first, so a save that fails is completed by the next successful read.
     * @param portalUrl The portal URL (e.g., 'https://s5.example.com')
     * @param seed The base64url-encoded seed used for key derivation
     * @param authToken The auth token received from the backend
     */
    async storePortalCredentials(
        portalUrl: string,
        seed: string,
        authToken: string,
        opts?: { signal?: AbortSignal },
    ): Promise<void> {
        this.assertOpen();
        throwIfAborted(opts?.signal, 'write');
        const release = await this.accountWriteLock.acquire('accounts');
        try {
            await this.storePortalCredentialsLocked(portalUrl, seed, authToken, opts);
        } finally {
            release();
        }
    }

    private async storePortalCredentialsLocked(
        portalUrl: string,
        seed: string,
        authToken: string,
        opts?: { signal?: AbortSignal },
    ): Promise<void> {
        this.addPortalHint(portalUrl);
        const status = await awaitWithSignal(this.loadStorageServicesOnce(false), opts?.signal, 'write');
        if (status.state === 'unavailable') throw status.error;

        const uri = new URL(portalUrl);
        const seedBytes = base64UrlNoPaddingDecode(seed);
        const id = `${uri.host}:${base64UrlNoPaddingEncode(seedBytes.slice(0, 12))}`;

        // Check for duplicate account on this host (handles both "host:seed" and bare "host" formats)
        const existing = this.recordAccountIdForHost(uri.host, true);
        if (existing !== undefined && existing !== id) {
            throw accountExistsError();
        }

        const entry: PendingAccount = {
            id,
            host: uri.host,
            url: `${uri.protocol}//${uri.host}`,
            seed,
            createdAt: new Date().toISOString(),
            state: 'registered',
        };
        throwIfAborted(opts?.signal, 'write');
        await this.authStore.put(this.getAuthTokenKey(id), new TextEncoder().encode(authToken));
        await this.writePendingAccount(entry);
        this.addAccountToRecord(id, entry.url, seed, entry.createdAt);
        await this.setupAccount(id);
        await this.saveStorageServices();
        await this.removePendingAccount(id);
    }

    /**
     * The account id the record (or this session) already holds for `host`, if any. The record
     * counts even when its login failed this session. A bare-host session portal (`setPortalAuth`)
     * counts only when `includeSessionBareHost` — `storePortalCredentials` always refused on it,
     * `registerAccount` never did.
     */
    private recordAccountIdForHost(host: string, includeSessionBareHost: boolean): string | undefined {
        const inRecord = (id: string) => id === host || id.startsWith(`${host}:`);
        const inSession = (id: string) => id.startsWith(`${host}:`) || (includeSessionBareHost && id === host);
        return Object.keys(this.accounts?.['accounts'] ?? {}).find(inRecord)
            ?? Object.keys(this.accountConfigs).find(inSession);
    }

    private addAccountToRecord(id: string, url: string, seed: string, createdAt: string): void {
        if (!this.accounts['accounts']) Object.assign(this.accounts, emptyAccounts());
        this.accounts['accounts'][id] ??= { 'url': url, 'seed': seed, 'createdAt': createdAt };
        if (!this.accounts['active'].includes(id)) this.accounts['active'].push(id);
        this.accounts['uploadOrder'] ??= { 'default': [] };
        if (!this.accounts['uploadOrder']['default'].includes(id)) this.accounts['uploadOrder']['default'].push(id);
    }

    // --- Pending accounts: encrypted at rest, keyed to this identity ---------------------------

    /** authStore key for this identity's pending accounts (an identity tag, not key material). */
    pendingAccountsKey(): string {
        const tag = bytesToHex(this.crypto.hashBlake3Sync(concatBytes(utf8ToBytes('s5-pending-accounts'), this.identity.hiddenDBKey))).slice(0, 24);
        return `identity_pending_accounts_v1_${tag}`;
    }

    private pendingAccountsEncryptionKey(): Uint8Array {
        return deriveHashInt(this.identity.hiddenDBKey, PENDING_ACCOUNTS_KEY_TWEAK, this.crypto);
    }

    private async readPendingAccounts(): Promise<PendingAccount[]> {
        const raw = await this.authStore.get(utf8ToBytes(this.pendingAccountsKey()));
        if (!raw) return [];
        try {
            const plain = await decryptMutableBytes(raw, this.pendingAccountsEncryptionKey(), this.crypto);
            return JSON.parse(bytesToUtf8(plain));
        } catch (e) {
            dbgError('IDENTITY', 'pendingAccounts', 'Unreadable pending record - ignoring', e);
            return [];
        }
    }

    private async writePendingAccounts(list: PendingAccount[]): Promise<void> {
        const plain = utf8ToBytes(JSON.stringify(list));
        const sealed = await encryptMutableBytes(plain, this.pendingAccountsEncryptionKey(), this.crypto);
        await this.authStore.put(utf8ToBytes(this.pendingAccountsKey()), sealed);
    }

    private async writePendingAccount(entry: PendingAccount): Promise<void> {
        const list = (await this.readPendingAccounts()).filter(p => p.id !== entry.id && p.host !== entry.host);
        list.push(entry);
        await this.writePendingAccounts(list);
    }

    private async removePendingAccount(id: string): Promise<void> {
        const list = await this.readPendingAccounts();
        const kept = list.filter(p => p.id !== id);
        if (kept.length !== list.length) await this.writePendingAccounts(kept);
    }

    /**
     * Drop pending entries the SAVED record holds. Never judge by the in-memory record: a merged
     * pending account whose re-save failed is in memory only, and pruning it would lose its seed.
     */
    private async prunePendingAccounts(): Promise<void> {
        const list = await this.readPendingAccounts();
        const kept = list.filter(p => !this.persistedAccountIds.has(p.id));
        if (kept.length !== list.length) await this.writePendingAccounts(kept);
    }

    /** Records of this identity on this device, sealed like the pending accounts. */
    get localRecords(): LocalRecords | undefined {
        const store = this.authStore;
        // Without a step no other tab can come between, or without removal, nothing can be kept safely.
        if (!store.putIfNewer || !store.delete) return undefined;
        const { crypto, identity } = this;
        const nameKey = deriveHashInt(identity.hiddenDBKey, LOCAL_RECORDS_NAME_TWEAK, crypto);
        const sealKey = deriveHashInt(identity.hiddenDBKey, LOCAL_RECORDS_KEY_TWEAK, crypto);
        const hide = (text: string) => bytesToHex(crypto.hashBlake3Sync(concatBytes(nameKey, utf8ToBytes(text)))).slice(0, 48);
        const prefix = `identity_local_v1_${hide('').slice(0, 24)}_`;
        const keyOf = (name: string) => utf8ToBytes(prefix + name);
        return {
            hide,
            get: (name) => store.get(keyOf(name)),
            putIf: (name, value, allowed) => store.putIfNewer!(keyOf(name), value, allowed, { durable: true }),
            delete: (name) => store.delete!(keyOf(name)),
            seal: (content) => encryptMutableBytes(content, sealKey, crypto),
            unseal: (sealed) => decryptMutableBytes(sealed, sealKey, crypto),
            randomId: () => bytesToHex(crypto.generateSecureRandomBytes(16)),
        };
    }

    /**
     * Set portal auth token for immediate use in current session.
     * This does NOT persist the token - use storePortalCredentials() for persistence.
     * @param portalUrl The portal URL (e.g., 'https://s5.example.com')
     * @param authToken The auth token to use for uploads
     */
    setPortalAuth(portalUrl: string, authToken: string): void {
        const uri = new URL(portalUrl);

        const portalConfig = new S5Portal(
            uri.protocol.replace(':', ''),
            uri.hostname + (uri.port ? `:${uri.port}` : ''),
            {
                'Authorization': `Bearer ${authToken}`,
            },
        );

        // Find existing account for this host and update it, or create new with host-only key
        let existingId: string | null = null;
        for (const id of Object.keys(this.accountConfigs)) {
            if (id === uri.host || id.startsWith(`${uri.host}:`)) {
                existingId = id;
                break;
            }
        }

        const id = existingId ?? uri.host;
        this.accountConfigs[id] = portalConfig;
        debug.api(' setPortalAuth: Portal configured for immediate use', {
            host: uri.host,
            updated: existingId !== null
        });
    }


    /**
     * Upload a blob to the first portal that accepts it.
     *
     * Load-aware (beta.57): a busy portal (429/503 — or two transient failures in a row) is not
     * retried in this call and enters a cool-down that every later upload honours without
     * contacting it; a transient failure is retried once after a jittered back-off; a rejected
     * request (other 4xx) or an integrity mismatch is not retried. Failure is an
     * `S5PortalError` carrying the status, the portal, the reason, `retryAfterMs` and the
     * per-portal `attempts`.
     */
    async uploadBlob(blob: Blob, opts?: UploadBlobOptions): Promise<BlobIdentifier> {
        this.assertOpen();
        const signal = opts?.signal;
        throwIfAborted(signal, 'write');
        this.assertHasPortal();
        const blake3Hash = opts?.hash ?? await this.crypto.hashBlake3Blob(blob);
        const expectedBlobIdentifier = new BlobIdentifier(concatBytes(new Uint8Array([MULTIHASH_BLAKE3]), blake3Hash), blob.size);

        const portals = Object.values(this.accountConfigs).filter(p => opts?.portal === undefined || p.host === opts.portal);
        if (portals.length === 0) throw new Error("No portals available for upload");
        debug.upload(' Portal: Starting upload', {
            blobSize: blob.size,
            portalsAvailable: portals.length,
            maxAttemptsPerPortal: opts?.maxAttempts ?? this.portalRetry.maxAttemptsPerPortal,
            expectedHash: Array.from(blake3Hash.slice(0, 8)).map(b => b.toString(16).padStart(2, '0')).join('')
        });

        // The bytes are kept after a successful upload, unless the caller does not want that: then the
        // blob is sent as it is, without a copy in memory.
        const blobBytes = opts?.cache === false ? undefined : new Uint8Array(await blob.arrayBuffer());
        const maxAttempts = opts?.maxAttempts ?? this.portalRetry.maxAttemptsPerPortal;

        const attempts: PortalAttempt[] = [];
        let busyRetryAfterMs: number | undefined;
        let busyStatus: number | undefined;
        let transientRetryAfterMs: number | undefined;
        let lastStatus: number | undefined;
        let lastFinal: 'transient' | 'rejected' | 'integrity' | undefined;

        const noteBusy = (ms: number, status?: number) => {
            busyRetryAfterMs = busyRetryAfterMs === undefined ? ms : Math.min(busyRetryAfterMs, ms);
            if (busyStatus === undefined && status !== undefined) busyStatus = status;
        };

        for (const portal of portals) {
            const host = portal.host;
            const cooling = portalCooldownRemaining(host, 'upload');
            if (cooling > 0) {
                // Do not contact a portal that told us (or showed us) it is overloaded.
                attempts.push({ portal: host, outcome: 'busy', skipped: true });
                noteBusy(cooling);
                continue;
            }

            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                const began = portalRequestBegins();
                const outcome = await this.uploadOnce(portal, blobBytes ?? blob, expectedBlobIdentifier, signal, opts?.timeoutMs);
                if (outcome.kind === 'aborted') {
                    // The portal keeps working on an abandoned request: back off from it (K14).
                    recordPortalAbort(host, 'upload', began, this.portalRetry);
                    throw new S5AbortError('write', signal?.reason);
                }
                if (outcome.kind === 'ok') {
                    recordPortalSuccess(host, 'upload', began);
                    // CRITICAL: Cache the blob content for immediate read-your-writes consistency
                    // This prevents 404s when P2P network hasn't propagated the new blob yet
                    const key = digestKey(expectedBlobIdentifier.hash);
                    if (blobBytes) this.setBlobInCache(key, blobBytes);
                    this.blobMisses.delete(key); // it exists now
                    debug.upload(' Portal: Upload successful', {
                        portal: host,
                        attempt,
                        verified: true,
                        cached: blobBytes !== undefined,
                    });
                    return expectedBlobIdentifier;
                }

                attempts.push({
                    portal: host, status: outcome.status, outcome: outcome.kind,
                    ...(outcome.cause !== undefined ? { cause: outcome.cause } : {}),
                });
                if (outcome.status !== undefined) lastStatus = outcome.status;
                debug.upload(' Portal: Upload attempt failed', { portal: host, attempt, kind: outcome.kind, status: outcome.status });

                if (outcome.kind === 'busy') {
                    noteBusy(recordPortalBusy(host, 'upload', outcome.status, outcome.retryAfterMs, this.portalRetry, began), outcome.status);
                    break;
                }
                if (outcome.kind === 'transient' || outcome.kind === 'timeout') {
                    lastFinal = 'transient';
                    if (outcome.retryAfterMs !== undefined && outcome.retryAfterMs > this.portalRetry.maxDelayMs) {
                        // The portal asked for a wait longer than we may hold the caller: stop and report.
                        noteBusy(recordPortalBusy(host, 'upload', outcome.status, outcome.retryAfterMs, this.portalRetry, began), outcome.status);
                        break;
                    }
                    const cooldown = recordPortalUploadFailure(host, began, this.portalRetry);
                    if (cooldown !== undefined) {
                        // Second transient failure in a row: treat the portal as busy.
                        noteBusy(cooldown, outcome.status);
                        break;
                    }
                    if (attempt < maxAttempts) {
                        const wait = Math.max(backoffDelay(attempt, this.portalRetry), outcome.retryAfterMs ?? 0);
                        await abortableSleep(wait, signal, 'write');
                        // Another upload has found out meanwhile that the portal is in trouble.
                        const cooling = portalCooldownRemaining(host, 'upload');
                        if (cooling === 0) continue;
                        noteBusy(cooling);
                        break;
                    }
                    transientRetryAfterMs = outcome.retryAfterMs;
                    break;
                }
                // rejected / integrity: retrying will not help
                lastFinal = outcome.kind;
                break;
            }
        }

        throw this.uploadFailure(attempts, {
            busyRetryAfterMs, busyStatus, transientRetryAfterMs, lastStatus, lastFinal,
        });
    }

    private assertHasPortal(): void {
        if (Object.keys(this.accountConfigs).length > 0) return;
        // While the account record cannot be read there is no portal account to upload with:
        // say so with the same typed, retryable error every refused account write uses.
        if (this.ssState === 'unavailable') {
            throw this.ssError ?? new S5StorageServicesUnavailableError();
        }
        throw new Error("No portals available for upload");
    }

    /** Hosts of the portals uploads go to, in the order they are tried. */
    uploadHosts(): string[] {
        this.assertHasPortal();
        return [...new Set(Object.values(this.accountConfigs).map(p => p.host))];
    }

    /** One upload request to one portal, classified. Bounded end to end (headers and body). */
    private async uploadOnce(
        portal: S5Portal,
        content: Uint8Array | Blob,
        expected: BlobIdentifier,
        signal?: AbortSignal,
        timeoutMs: number = PORTAL_UPLOAD_TIMEOUT_MS,
    ): Promise<
        | { kind: 'ok' }
        | { kind: 'aborted' }
        | { kind: 'busy' | 'transient' | 'rejected' | 'integrity' | 'timeout'; status?: number; retryAfterMs?: number; cause?: string }
    > {
        // Get environment-appropriate HTTP client
        const { fetch, FormData } = await this.getHttpClient();
        const file = new File([content as BlobPart], 'file', { type: 'application/octet-stream' });
        const formData = new FormData();
        formData.append('file', file);

        const uploadUrl = portal.apiURL(portalUploadEndpoint);
        const authHeader = portal.headers['Authorization'] || portal.headers['authorization'] || '';

        // Bounded like every other network wait — and now including the response body, which
        // was read after the timer had been cleared. Generous: uploads are legitimately slow.
        const controller = new AbortController();
        const timer = setTimeout(
            () => controller.abort(new Error(`portal upload timeout after ${timeoutMs}ms`)),
            timeoutMs
        );
        const unlink = linkAbort(signal, controller);
        const failed = (e: unknown, status?: number) =>
            signal?.aborted ? { kind: 'aborted' as const }
                : controller.signal.aborted ? { kind: 'timeout' as const, status }
                    : { kind: 'transient' as const, status, cause: networkErrorCause(e) };
        try {
            let res: any;
            try {
                res = await abortable(
                    fetch(uploadUrl, {
                        method: 'POST',
                        headers: { 'Authorization': authHeader },
                        body: formData,
                        signal: controller.signal,
                    } as any),
                    controller.signal
                );
            } catch (e) {
                return failed(e);
            }
            if (!res.ok) {
                const retryAfterMs = parseRetryAfter(res.headers?.get?.('retry-after'));
                try {
                    const text = await abortable(res.text(), controller.signal);
                    debug.upload(' Portal: Upload rejected', { status: res.status, body: String(text).slice(0, 200) });
                } catch { /* the status is what matters */ }
                return { kind: classifyStatus(res.status), status: res.status, retryAfterMs };
            }
            let responseData: any;
            try {
                responseData = await abortable(res.json(), controller.signal);
            } catch (e) {
                return failed(e, res.status);
            }
            let bid: BlobIdentifier;
            try {
                bid = BlobIdentifier.decode(responseData.cid);
            } catch {
                return { kind: 'integrity', status: res.status };
            }
            if (bid.toHex() !== expected.toHex()) {
                debug.upload(' Portal: Integrity check failed', { portal: portal.host, got: String(bid), expected: String(expected) });
                return { kind: 'integrity', status: res.status };
            }
            return { kind: 'ok' };
        } finally {
            clearTimeout(timer);
            unlink();
        }
    }

    private uploadFailure(
        attempts: PortalAttempt[],
        s: {
            busyRetryAfterMs?: number;
            busyStatus?: number;
            transientRetryAfterMs?: number;
            lastStatus?: number;
            lastFinal?: 'transient' | 'rejected' | 'integrity';
        },
    ): S5PortalError {
        const tried = attempts.filter(a => !a.skipped);
        const firstHost = attempts[0]?.portal;
        if (s.busyRetryAfterMs !== undefined) {
            const secs = Math.ceil(s.busyRetryAfterMs / 1000);
            const status = s.busyStatus !== undefined ? ` (HTTP ${s.busyStatus})` : '';
            const what = tried.length === 0 ? 'every portal is cooling down' : `portal busy${status}`;
            return new S5PortalError(
                `Failed to upload blob: ${what}; retry after ${secs}s`,
                { reason: 'busy', operation: 'upload', portal: firstHost, status: s.busyStatus, retryAfterMs: s.busyRetryAfterMs, attempts },
            );
        }
        const reason = s.lastFinal ?? 'transient';
        const status = s.lastStatus !== undefined ? ` (HTTP ${s.lastStatus})` : '';
        const detail = reason === 'integrity'
            ? 'the portal returned a different blob than was sent'
            : reason === 'rejected'
                ? `the portal rejected it${status}`
                : `transient failure${status}; retry later`;
        return new S5PortalError(
            `Failed to upload blob: ${detail}`,
            { reason, operation: 'upload', portal: tried[tried.length - 1]?.portal ?? firstHost, status: s.lastStatus, retryAfterMs: s.transientRetryAfterMs, attempts },
        );
    }

    pinHash(hash: Uint8Array): Promise<void> {
        throw new Error("Method not implemented.");
    }
    async unpinHash(hash: Uint8Array): Promise<void> {
        // TODO Implement method
        return;
    }

    /**
     * Download a blob: own-upload cache, then P2P, then each portal.
     *
     * Load-aware (beta.57): a miss is remembered per digest for a short TTL, so repeated reads of
     * a missing blob cost neither the P2P wait nor a portal lookup; portals in cool-down are not
     * contacted; and the failure says what happened at every source:
     * - `S5BlobNotFoundError` (not retryable) — every configured portal answered its authoritative
     *   "not stored here" (`404` + `X-S5-Blob-Status: not-found`); P2P is never authoritative;
     * - `S5BlobUnavailableError` (retryable, `retryAfterMs`) — anything else.
     * `bypassCache` skips both caches (for callers whose question is "does the network have it now").
     * `cache: false` does the same and also keeps nothing (for large pieces that are read once).
     */
    async downloadBlobAsBytes(hash: Uint8Array, opts?: DownloadBlobOptions): Promise<Uint8Array> {
        const signal = opts?.signal;
        throwIfAborted(signal, 'read');
        const key = digestKey(hash);
        const digest = hash.length === 33 ? hash.slice(1) : hash.slice();
        const cid = new BlobIdentifier(new Uint8Array([PORTAL_BLOB_ID_MULTIHASH, ...digest]), 0).toBase58();

        const keep = opts?.cache !== false;
        if (keep && !opts?.bypassCache) {
            // CRITICAL: Check blob cache FIRST for read-your-writes consistency
            const cached = this.getBlobFromCache(key);
            if (cached) {
                debug.cache('Serving from cache, skipping P2P %O', { hash: key.slice(0, 16) + '...', size: cached.length });
                return cached;
            }
            const miss = this.blobMisses.get(key);
            if (miss && miss.until > Date.now()) {
                const kept = await this.node.kept?.find(digest); // another instance may have got it since
                if (kept) return kept;
                throw this.blobMissError(miss, true);
            }
            if (miss) this.blobMisses.delete(key);
        }

        // Peers first. When they have no address left to ask, or only late ones, the portals are asked as well
        // (beta.64), and a late address wins if its content is complete before a portal begins to answer. When
        // a portal begins, the addresses are given up, so that a large file is not loaded twice, unless one
        // that began in time is sending; if the portal then fails, they are asked anew.
        let peerStop: AbortController | undefined, unlink = () => {};
        const portalStop = new AbortController();
        let peerError: unknown;
        let result: PortalDownloads | undefined;
        const done = (bytes: Uint8Array) => { this.blobMisses.delete(key); return bytes; };
        const started = Date.now();
        let sending = false;
        const askPeers = async (onStalled?: () => void, timeoutMs?: number): Promise<Uint8Array | undefined> => {
            const stop = (peerStop = new AbortController());
            unlink();
            unlink = linkAbort(signal, stop);
            try {
                return await this.node.downloadBlobAsBytes(
                    // A copy: the node rewrites the multihash byte in place.
                    new Uint8Array([MULTIHASH_BLAKE3, ...digest]),
                    {
                        signal: stop.signal, bodyTimeoutMs: opts?.timeoutMs, headersTimeoutMs: opts?.headersTimeoutMs, offlineMs: PEERLESS_WAIT_MS,
                        bypassCache: opts?.bypassCache, cache: keep, timeoutMs, onStalled, onSending: (now) => { sending = now; }, othersHaveNothing: () => result?.notFound === true,
                    },
                );
            } catch (e) {
                peerError = e;
                return undefined;
            }
        };
        try {
            let stalled = () => {};
            const needPortals = new Promise<undefined>((r) => { stalled = () => r(undefined); });
            const peers = askPeers(keep ? stalled : undefined);
            const early = await Promise.race([peers, needPortals]);
            if (early) return done(early);
            throwIfAborted(signal, 'read');

            let givenUp = false;
            const portals = this.askPortals(cid, digest, signal, portalStop.signal, opts?.timeoutMs, () => {
                if (sending) return;
                givenUp = true;
                peerStop?.abort();
            });
            const faster = await Promise.race([peers, portals.then(() => undefined)]);
            if (faster) return done(faster);
            result = await portals;
            if (result.bytes) {
                if (keep) {
                    this.setBlobInCache(key, result.bytes);
                    this.node.kept?.keep(digest, result.bytes);
                }
                return done(result.bytes);
            }
            // No portal has delivered it. A late address, or one that is named only now, still may.
            let late = await peers;
            throwIfAborted(signal, 'read');
            if (!late && givenUp && keep) late = await askPeers(undefined, Math.max(PEERS_AGAIN_MS, PEERS_MS - (Date.now() - started)));
            if (late) return done(late);
            throwIfAborted(signal, 'read');
        } finally {
            unlink();
            peerStop?.abort();
            portalStop.abort();
        }
        const msg = ((peerError as Error | undefined)?.message ?? 'timeout').toLowerCase();
        const attempts: PortalAttempt[] = [
            { portal: 'p2p', outcome: msg.includes('timeout') || isS5AbortError(peerError) ? 'timeout' : 'error' },
            ...result.attempts,
        ];
        const busyRetryAfterMs = result.busyRetryAfterMs;

        const portalAttempts = result.attempts;
        const notFound = result.notFound;
        const allBusy = portalAttempts.length > 0 && portalAttempts.every(a => a.outcome === 'busy');
        // Every portal busy: nothing can help before its cool-down ends, so remember the miss that
        // long. Authoritative "not stored": the longer TTL. Any other mix: the short TTL, or the
        // earliest cool-down end if sooner.
        // Nothing is remembered with `cache: false`: only a busy portal is a reason to wait then.
        const ttl = !keep ? busyRetryAfterMs ?? 0 : notFound
            ? this.blobMissOptions.notFoundTtlMs
            : allBusy && busyRetryAfterMs !== undefined
                ? busyRetryAfterMs
                : Math.min(this.blobMissOptions.unavailableTtlMs, busyRetryAfterMs ?? Infinity);
        const miss: BlobMiss = { until: Date.now() + ttl, notFound, cid, attempts };
        if (keep) this.rememberBlobMiss(key, miss);
        throw this.blobMissError(miss, false);
    }

    /**
     * Ask the portals, one after the other. `stop` ends that because the file is being delivered by a peer:
     * it is no failure of the portal, and nothing is recorded. `onAnswer`: a portal begins to send it.
     */
    private async askPortals(
        cid: string, digest: Uint8Array, signal: AbortSignal | undefined, stop: AbortSignal, timeoutMs: number | undefined, onAnswer: () => void,
    ): Promise<PortalDownloads> {
        const attempts: PortalAttempt[] = [];
        let busyRetryAfterMs: number | undefined;
        const noteBusy = (ms: number) => {
            busyRetryAfterMs = busyRetryAfterMs === undefined ? ms : Math.min(busyRetryAfterMs, ms);
        };
        const either = new AbortController();
        const unlink = [linkAbort(signal, either), linkAbort(stop, either)];
        try {
            for (const portal of this.downloadPortals()) {
                const host = portal.host;
                const cooling = portalCooldownRemaining(host, 'download');
                if (cooling > 0) {
                    attempts.push({ portal: host, outcome: 'busy', skipped: true });
                    noteBusy(cooling);
                    continue;
                }
                throwIfAborted(signal, 'read');
                if (stop.aborted) return { attempts, notFound: false, stopped: true };
                const began = portalRequestBegins();
                const r = await this.portalDownloadOnce(portal, cid, digest, either.signal, timeoutMs, onAnswer);
                if (r.kind === 'aborted') {
                    if (!signal?.aborted) return { attempts, notFound: false, stopped: true };
                    recordPortalAbort(host, 'download', began, this.portalRetry); // K14
                    throw new S5AbortError('read', signal.reason);
                }
                if (r.kind === 'ok') {
                    recordPortalSuccess(host, 'download', began);
                    debug.download(' Portal fallback SUCCESS', { portal: host, size: r.bytes.length, verified: true });
                    return { attempts, notFound: false, bytes: r.bytes };
                }
                attempts.push({
                    portal: host,
                    status: r.status,
                    outcome: r.kind === 'not-found' ? 'not-found'
                        : r.kind === 'busy' ? 'busy'
                        : r.kind === 'timeout' ? 'timeout'
                        : r.kind === 'integrity' ? 'integrity'
                        : r.kind === 'transient' ? 'transient' : 'error',
                });
                if (r.kind === 'busy') {
                    noteBusy(recordPortalBusy(host, 'download', r.status, r.retryAfterMs, this.portalRetry, began));
                } else if (r.kind === 'timeout' || r.kind === 'transient') {
                    // The portal keeps working on an abandoned lookup: back off from it, never re-send at once.
                    const cooldown = recordPortalTransient(host, 'download', this.portalRetry, began);
                    if (cooldown !== undefined) noteBusy(cooldown);
                } else if (r.kind === 'not-found') {
                    recordPortalSuccess(host, 'download', began); // it answered promptly and definitively
                }
            }
        } finally {
            for (const u of unlink) u();
        }
        const notFound = attempts.length > 0 && attempts.every(a => !a.skipped && a.outcome === 'not-found');
        return { attempts, notFound, busyRetryAfterMs };
    }

    /** Logged-in portals first, then hinted ones (unauthenticated reads), one per host. */
    private downloadPortals(): S5Portal[] {
        const byHost = new Map<string, S5Portal>();
        for (const p of Object.values(this.accountConfigs)) if (!byHost.has(p.host)) byHost.set(p.host, p);
        for (const p of this.portalHints.values()) if (!byHost.has(p.host)) byHost.set(p.host, p);
        return [...byHost.values()];
    }

    private rememberBlobMiss(key: string, miss: BlobMiss): void {
        this.blobMisses.delete(key);
        this.blobMisses.set(key, miss);
        while (this.blobMisses.size > this.blobMissOptions.maxEntries) {
            const oldest = this.blobMisses.keys().next().value;
            if (oldest === undefined) break;
            this.blobMisses.delete(oldest);
        }
    }

    /** Build the typed error for a miss. Wording avoids absence phrases (see errors.ts). */
    private blobMissError(miss: BlobMiss, cached: boolean): S5BlobUnavailableError | S5BlobNotFoundError {
        const retryAfterMs = Math.max(0, miss.until - Date.now());
        const summary = miss.attempts
            .map(a => `${a.portal}: ${a.skipped ? 'cooling down' : a.outcome === 'not-found' ? 'not stored' : a.outcome}${a.status !== undefined ? ` (HTTP ${a.status})` : ''}`)
            .join('; ');
        const attempts = miss.attempts.map(a => ({ ...a }));
        if (miss.notFound) {
            return new S5BlobNotFoundError(
                `Blob is not stored on any configured portal (${summary}); it appears if uploaded again`,
                { cid: miss.cid, cached, retryAfterMs, attempts },
            );
        }
        return new S5BlobUnavailableError(
            `Blob unavailable: no source delivered it (${summary})${cached ? ' [recent attempt remembered]' : ''}; retry after ${Math.ceil(retryAfterMs / 1000)}s`,
            { cid: miss.cid, cached, retryAfterMs, attempts },
        );
    }

    /** One `/s5/blob/<id>` request to one portal, classified per the portal's signal (K25). */
    private async portalDownloadOnce(
        portal: S5Portal,
        cid: string,
        digest: Uint8Array,
        signal?: AbortSignal,
        bodyTimeoutMs: number = PORTAL_BODY_TIMEOUT_MS,
        onAnswer?: () => void,
    ): Promise<
        | { kind: 'ok'; bytes: Uint8Array }
        | { kind: 'aborted' }
        | { kind: 'not-found' | 'busy' | 'transient' | 'timeout' | 'integrity' | 'error'; status?: number; retryAfterMs?: number }
    > {
        const downloadUrl = `${portal.protocol}://${portal.host}/s5/blob/${cid}`;
        const { fetch } = await this.getHttpClient();
        // This fallback is the path a hung P2P download is supposed to escape to, so it must
        // never be able to hang itself. Headers/body split as in S5Node.downloadBlobAsBytes.
        const controller = new AbortController();
        let headersTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(
            () => controller.abort(new Error(`portal headers timeout after ${PORTAL_HEADERS_TIMEOUT_MS}ms`)),
            PORTAL_HEADERS_TIMEOUT_MS
        );
        let bodyTimer: ReturnType<typeof setTimeout> | undefined;
        const unlink = linkAbort(signal, controller);
        try {
            let res: any;
            try {
                res = await abortable(fetch(downloadUrl, { headers: portal.headers, signal: controller.signal } as any), controller.signal);
            } catch {
                if (signal?.aborted) return { kind: 'aborted' };
                return { kind: controller.signal.aborted ? 'timeout' : 'transient' };
            }
            clearTimeout(headersTimer);
            headersTimer = undefined;
            if (res.ok) {
                if (controller.signal.aborted) return { kind: 'aborted' }; // a peer was faster in the same moment
                onAnswer?.();
                bodyTimer = setTimeout(
                    () => controller.abort(new Error(`portal body timeout after ${bodyTimeoutMs}ms`)),
                    bodyTimeoutMs
                );
                let bytes: Uint8Array;
                try {
                    bytes = new Uint8Array(await abortable(res.arrayBuffer(), controller.signal));
                } catch {
                    if (signal?.aborted) return { kind: 'aborted' };
                    return { kind: controller.signal.aborted ? 'timeout' : 'transient', status: res.status };
                }
                const got = await this.crypto.hashBlake3(bytes);
                return areArraysEqual(got, digest) ? { kind: 'ok', bytes } : { kind: 'integrity', status: res.status };
            }
            const status: number = res.status;
            // Authoritative only with the portal's explicit header — a bare 404 is not.
            const blobStatus = String(res.headers?.get?.('x-s5-blob-status') ?? '').toLowerCase();
            if (status === 404 && blobStatus === 'not-found') return { kind: 'not-found', status };
            const cls = classifyStatus(status);
            if (cls === 'busy') return { kind: 'busy', status, retryAfterMs: parseRetryAfter(res.headers?.get?.('retry-after')) };
            if (cls === 'transient') return { kind: 'transient', status };
            return { kind: 'error', status };
        } finally {
            clearTimeout(headersTimer);
            clearTimeout(bodyTimer);
            unlink();
        }
    }

    /**
     * Download content by CID from S5 network
     *
     * This method allows downloading public content using only a CID (Content Identifier).
     * It uses the P2P network to discover download URLs (like signed Cloudflare R2 URLs)
     * and verifies the downloaded data matches the CID hash.
     *
     * @param cid - The CID as string (53-char raw hash or 59-char BlobIdentifier) or 32-byte Uint8Array
     * @returns The downloaded content as Uint8Array
     * @throws Error if download fails or hash verification fails
     *
     * @example
     * ```typescript
     * // Download by BlobIdentifier CID string
     * const data = await api.downloadByCID('blobb4qvvwvlw3o7y...');
     *
     * // Download by raw hash CID
     * const data = await api.downloadByCID('bik23kv3nxp4...');
     *
     * // Download by raw hash bytes
     * const data = await api.downloadByCID(hash);
     * ```
     */
    async downloadByCID(cid: string | Uint8Array, opts?: { signal?: AbortSignal }): Promise<Uint8Array> {
        // Import CID utilities and constants
        const { cidStringToHash } = await import('../fs/cid-utils.js');
        const { MULTIHASH_BLAKE3 } = await import('../constants.js');

        // Extract raw 32-byte hash from CID
        let rawHash: Uint8Array;

        if (cid instanceof Uint8Array) {
            if (cid.length !== 32) {
                throw new Error(`Invalid CID size: expected 32 bytes, got ${cid.length} bytes`);
            }
            rawHash = cid;
        } else if (typeof cid === 'string') {
            if (cid.length === 0) {
                throw new Error('CID string cannot be empty');
            }
            rawHash = cidStringToHash(cid);
        } else {
            throw new Error('CID must be a string or Uint8Array');
        }

        // Create hash with MULTIHASH prefix for downloadBlobAsBytes
        const hashWithPrefix = new Uint8Array(33);
        hashWithPrefix[0] = MULTIHASH_BLAKE3;
        hashWithPrefix.set(rawHash, 1);

        debug.upload(' downloadByCID: Starting P2P download', {
            cidType: cid instanceof Uint8Array ? 'Uint8Array' : 'string',
            hashPrefix: Array.from(rawHash.slice(0, 4)).map(b => b.toString(16).padStart(2, '0')).join('')
        });

        // Use P2P-based download (discovers signed URLs via network)
        const data = await this.downloadBlobAsBytes(hashWithPrefix, opts?.signal ? { signal: opts.signal } : undefined);

        debug.upload(' downloadByCID: Download complete', {
            size: data.length,
            verified: true
        });

        return data;
    }

    registryGet(pk: Uint8Array, opts?: { requireAnswer?: boolean }): Promise<RegistryEntry | undefined> {
        return this.node.registryGet(pk, opts);
    }
    registryListen(pk: Uint8Array): AsyncIterator<RegistryEntry> {
        return this.node.registryListen(pk);
    }
    registrySet(entry: RegistryEntry): Promise<void> {
        return this.node.registrySet(entry);
    }
    streamSubscribe(pk: Uint8Array, afterTimestamp?: number, beforeTimestamp?: number): AsyncIterator<StreamMessage> {
        return this.node.streamSubscribe(pk, afterTimestamp, beforeTimestamp);
    }
    streamPublish(msg: StreamMessage): Promise<void> {
        return this.node.streamPublish(msg);
    }
    get crypto(): CryptoImplementation {
        return this.node.crypto;
    }
}