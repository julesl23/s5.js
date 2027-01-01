import { CryptoImplementation } from "../api/crypto.js";
import { S5APIInterface } from "../api/s5.js";
import { BlobIdentifier } from "../identifier/blob.js";
import { KeyValueStore } from "../kv/kv.js";
import { RegistryEntry } from "../registry/entry.js";
import { StreamMessage } from "../stream/message.js";
import { areArraysEqual } from "../util/arrays.js";
import { base64UrlNoPaddingEncode } from "../util/base64.js";
import { debug } from "../util/debug.js";
import { abortable } from "../util/abortable.js";
import { abortableSleep, linkAbort, throwIfAborted } from "../util/abort.js";
import { KeptFiles } from "./kept-files.js";
import { P2P } from "./p2p.js";
import { S5RegistryService } from "./registry.js";
import { isPrivateAddress } from '../util/private-address.js';

type OpenKeyValueStoreFunction = (name: string) => Promise<KeyValueStore>;

/** Options for `S5Node.downloadBlobAsBytes` (the positional form is still accepted). */
export interface NodeDownloadOptions {
    /** Discovery budget (default 10000 ms). */
    timeoutMs?: number;
    headersTimeoutMs?: number;
    bodyTimeoutMs?: number;
    exhaustedGraceMs?: number;
    /** Give up after this long without any connected peer (default: `timeoutMs`). For callers that have another source. */
    offlineMs?: number;
    /** Do not use a file kept on this device: ask the network now. */
    bypassCache?: boolean;
    /** `false`, for pieces of large files: like `bypassCache`, keep nothing either, and drop a source that is slow to answer. */
    cache?: boolean;
    /** Called once when no address is left to ask: another source may be asked now. Slow ones can still answer. */
    onStalled?: () => void;
    /** Called with `true` when an address that answers in time begins to send the content, and with `false` when that has ended. */
    onSending?: (sending: boolean) => void;
    /** True once the other sources have said that they do not have it: a late address gets only `exhaustedGraceMs` more then. */
    othersHaveNothing?: () => boolean;
    /** Caller cancellation: stops the discovery wait and any in-flight request (`S5AbortError`). */
    signal?: AbortSignal;
}

/** One address that was asked for a blob. */
interface Attempt {
    state: 'asked' | 'answering' | 'ended';
    /** No answer within `headersTimeoutMs`. It can still win, but the next source is asked meanwhile. */
    late?: boolean;
    controller: AbortController;
    /** Ended by us because it is not needed any more: says nothing about the address. */
    dropped?: boolean;
    /** The content, once it was checked against the hash. */
    bytes?: Uint8Array;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

export class S5Node implements S5APIInterface {
    readonly crypto: CryptoImplementation;
    p2p!: P2P;
    registry!: S5RegistryService;
    private blobDB!: KeyValueStore;
    /** Small files that were downloaded. Undefined before `init`. */
    kept?: KeptFiles;

    constructor(crypto: CryptoImplementation) {
        this.crypto = crypto;
    }

    /**
     * Fetch from an address a peer named. The address itself was judged when the record came in
     * (`P2P.addStorageLocation`); here every redirect on the way is judged like it, so that a
     * public address cannot send the request on to the machine itself or its own network.
     *
     * Redirects are followed by hand for that. A browser does not show where a redirect leads
     * (`opaqueredirect`); there it is left to the browser, which has its own rules for requests
     * from a page into a private network.
     */
    private async fetchLocation(url: string, signal: AbortSignal): Promise<Response> {
        if (this.p2p?.allowPrivateLocations) return fetch(url, { signal });
        let at = url;
        for (let step = 0; step <= MAX_REDIRECTS; step++) {
            const res = await fetch(at, { signal, redirect: 'manual' });
            if ((res as any).type === 'opaqueredirect') return fetch(url, { signal, redirect: 'follow' });
            const to = REDIRECTS.has(res.status) ? res.headers?.get('location') : null;
            if (!to) return res;
            void res.body?.cancel().catch(() => {});
            const next = new URL(to, at);
            if ((next.protocol !== 'http:' && next.protocol !== 'https:') || isPrivateAddress(next.href)) {
                throw new Error('redirect to an address inside the machine or its network refused');
            }
            at = next.href;
        }
        throw new Error('too many redirects');
    }

    /** Forget what this device stored about the network: the registry entries and blobs kept here. */
    async forgetDevice(): Promise<void> {
        await this.registry?.forgetDevice();
        if (this.kept) await this.kept.forget();
        else await this.blobDB?.clear?.();
    }

    async init(openKeyValueStore: OpenKeyValueStoreFunction): Promise<void> {
        debug.node('S5Node.init() - s5.js beta.36');
        const p2p = await P2P.create(this.crypto);
        this.blobDB = await openKeyValueStore("s5_blob");
        this.kept = new KeptFiles(this.crypto, this.blobDB);
        const registryDB = await openKeyValueStore("s5_registry");
        this.p2p = p2p;
        this.registry = new S5RegistryService(p2p, registryDB);
        p2p.registry = this.registry;
    }

    /**
     * Block until the node is connected to the S5 network.
     *
     * Bounded: this used to spin forever, so a consumer whose network never came up hung
     * at `S5.create()` with no error to act on. The message distinguishes "never initialised" from
     * "initialised but no peers" so a bridge log says which one happened.
     */
    async ensureInitialized(timeoutMs: number = 30000): Promise<void> {
        const start = Date.now();
        while (this.p2p === undefined || !this.p2p.isConnectedToNetwork) {
            if (Date.now() - start > timeoutMs) {
                throw new Error(
                    this.p2p === undefined
                        ? `S5 node was never initialised (p2p is undefined) after ${timeoutMs}ms — call init() first`
                        : `S5 node is not connected to the S5 network after ${timeoutMs}ms`
                );
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    }
    /**
     * Download a blob from any P2P-advertised location.
     *
     * Every network wait here is bounded. Previously the global budget was evaluated only
     * BETWEEN `while` iterations while the `fetch` inside the `for` loop carried no signal,
     * so one advertised location that accepted the connection and never responded parked
     * the await forever: the function neither returned nor threw, which made the portal
     * fallback in `identity/api.ts` — and every retry/repair path above it — unreachable.
     *
     * Timeouts are split connect/read on purpose (see IMPLEMENTATION_NODE_TIMEOUTS.md, R2):
     * a single per-attempt signal stays armed after the headers arrive and would abort the
     * BODY too, cutting off a slow-but-alive peer mid-transfer and never retrying it. So:
     *
     * @param timeoutMs        budget for the discovery LOOP only — an in-flight transfer is
     *                         never killed by it, exactly as before.
     * @param headersTimeoutMs per attempt, request → response headers. The reported failure
     *                         mode is "accepts the connection but never responds". Since beta.64
     *                         the request goes on after it and the next source is asked as well;
     *                         such a late one has until `timeoutMs` to begin.
     * @param bodyTimeoutMs    per attempt, armed only once headers have arrived. Bounds a
     *                         stalled stream without policing throughput.
     * @param exhaustedGraceMs how long to keep waiting after EVERY known location has been
     *                         tried and failed. Such a blob used to spin on `sleep(10)` for
     *                         the whole `timeoutMs` even though the loop could make no
     *                         progress — with a directory fanning out to many children that
     *                         cost minutes. New locations can still arrive from P2P, so this
     *                         is a short grace rather than an immediate give-up, and it
     *                         resets whenever an untried location appears. Safe to keep
     *                         short: a failure falls through to the portal fallback in
     *                         `identity/api.ts`, measured by the reporter at 0.2s.
     */
    async downloadBlobAsBytes(
        hash: Uint8Array,
        timeoutOrOptions: number | NodeDownloadOptions = 10000,
        headersTimeoutMs: number = 3000,
        bodyTimeoutMs: number = 60000,
        exhaustedGraceMs: number = 1000
    ): Promise<Uint8Array> {
        // Accept the options object `S5APIInterface` callers pass (beta.57) as well as the positional
        // numbers: an object landing in a numeric budget made `Date.now() - start > {…}` always false
        // — the budget never expired (the beta.55 infinite wait, back). A bare S5Node is FS5's api
        // whenever there is no identity.
        const opts: NodeDownloadOptions = typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null
            ? timeoutOrOptions : { timeoutMs: timeoutOrOptions };
        const { signal, offlineMs = Infinity, timeoutMs = 10000, cache = true } = opts;
        headersTimeoutMs = opts.headersTimeoutMs ?? headersTimeoutMs;
        bodyTimeoutMs = opts.bodyTimeoutMs ?? bodyTimeoutMs;
        exhaustedGraceMs = opts.exhaustedGraceMs ?? exhaustedGraceMs;

        throwIfAborted(signal, 'read');
        hash[0] = 0x1f;
        const digest = hash.slice(1);
        if (cache && !opts.bypassCache) {
            const kept = await this.kept?.find(digest);
            if (kept) return kept;
            throwIfAborted(signal, 'read');
        }
        this.p2p.sendHashRequest(hash, [3, 5]);
        const hashStr = base64UrlNoPaddingEncode(hash);
        const named = `(hash: ${hashStr.slice(0, 16)}...)`;

        debug.download('Download requested %O', {
            hash: hashStr.slice(0, 16) + '...',
            network: 'P2P',
            discovering: true
        });

        const startTime = Date.now();
        const attempts = new Map<string, Attempt>();
        /** Addresses that were ended for another one, which has failed then. Asked again, but nobody waits for them. */
        const again = new Set<string>();
        const running = (which: (a: Attempt) => unknown = () => true) => [...attempts.values()].filter((a) => a.state !== 'ended' && which(a));
        let lastError: string | null = null;
        // Set once every known location has been tried and failed (null = not exhausted).
        let exhaustedSince: number | null = null;
        let offlineSince: number | null = null;
        let stalled = false;
        let changed = () => {};
        const drop = (a: Attempt) => {
            a.dropped = true;
            a.controller.abort(new Error('no longer needed'));
        };

        /**
         * Ask one address. Bounded by two timers: one until the answer begins, then one for the content.
         * With the first the request is not dropped (beta.64): it is `late`, the next source is asked as
         * well, and who has the whole content first wins. Only `cache: false` (pieces of large files) drops it.
         * One that begins in time is taken, and late ones are ended, so that a large file is not loaded twice.
         * One that begins late ends nobody: it may be slow all the way.
         */
        const ask = async (url: string): Promise<void> => {
            const controller = new AbortController();
            const unlink = linkAbort(signal, controller);
            const attempt: Attempt = { state: 'asked', controller, late: again.has(url) };
            attempts.set(url, attempt);
            let bodyTimer: ReturnType<typeof setTimeout> | undefined;
            const headersTimer = setTimeout(() => {
                const late = `headers timeout after ${headersTimeoutMs}ms`;
                if (!cache) return controller.abort(new Error(late));
                lastError = late;
                attempt.late = true;
                changed();
            }, headersTimeoutMs);
            try {
                // `abortable` wraps the fetch as well as the body read: passing the signal asks the
                // runtime to abort the socket, but it does not GUARANTEE this call returns — a
                // non-cooperative fetch (or a runtime with a partial AbortSignal implementation)
                // would still park here. Nothing below may depend on someone else's cooperation.
                const res = await abortable(this.fetchLocation(url, controller.signal), controller.signal);
                clearTimeout(headersTimer);
                if (controller.signal.aborted) throw controller.signal.reason; // another source began in the same moment
                if (res.status === 404) {
                    lastError = '404 not found';
                    console.debug(`[S5] 404 from ${url}`);
                } else if (res.status >= 200 && res.status < 300) {
                    attempt.state = 'answering';
                    if (!attempt.late) {
                        for (const other of running((a) => a !== attempt)) drop(other);
                        opts.onSending?.(true);
                    }
                    bodyTimer = setTimeout(
                        () => controller.abort(new Error(`body timeout after ${bodyTimeoutMs}ms`)),
                        bodyTimeoutMs
                    );
                    const bytes = new Uint8Array(await abortable(res.arrayBuffer(), controller.signal));
                    if (areArraysEqual(await this.crypto.hashBlake3(bytes), digest)) {
                        debug.download('Download complete %O', { url, size: bytes.length, verified: true, hashMatch: 'blake3' });
                        attempt.bytes = bytes;
                    }
                }
            } catch (e) {
                // Record it: the thrown message below is a consumer's only diagnostic, and it must keep
                // containing "not found" so the FS layer still types this as a retryable S5DirectoryLoadError.
                if (!signal?.aborted && !attempt.dropped) {
                    lastError = (e as Error)?.message || String(e);
                    console.debug('downloadBlobAsBytes', hash, e);
                }
            } finally {
                if (attempt.state === 'answering' && !attempt.bytes && !attempt.dropped) {
                    for (const [u, a] of attempts) if (a.dropped) { attempts.delete(u); again.add(u); }
                }
                if (attempt.state === 'answering' && !attempt.late) opts.onSending?.(false);
                attempt.state = 'ended';
                clearTimeout(headersTimer);
                clearTimeout(bodyTimer);
                unlink();
                changed();
            }
        };

        try {
            while (true) {
                throwIfAborted(signal, 'read');
                const won = [...attempts.values()].find((a) => a.bytes)?.bytes;
                if (won) {
                    if (cache) this.kept?.keep(digest, won);
                    return won;
                }
                // One that is in its first seconds, or began in them, is waited for before another is asked.
                if (running((a) => !a.late).length === 0) {
                    const over = Date.now() - startTime > timeoutMs;
                    const sending = running((a) => a.state === 'answering').length > 0;
                    if (over && !sending) {
                        throw new Error(`Blob not found: ${lastError || 'timeout'} ${named}`);
                    }
                    // Read the map each time: a location may have arrived meanwhile.
                    const known = this.p2p.blobLocations.get(hashStr) ?? [];
                    const open = over ? [] : known.filter((l) => !attempts.has(l.parts[0]));
                    const next = open.find((l) => !again.has(l.parts[0])) ?? open[0]; // one never asked comes first
                    if (next) {
                        void ask(next.parts[0]);
                    } else {
                        // "Still discovering" and "every known location has failed" are different states and
                        // deserve different waits. Zero known locations is NOT exhaustion: that is the
                        // discovery case, which keeps the full budget, so a blob whose locations have not
                        // propagated yet is never abandoned early.
                        if (!stalled && (known.length > 0 || Date.now() - startTime > headersTimeoutMs)) {
                            stalled = true;
                            opts.onStalled?.();
                        }
                        // A late one has the whole budget, unless nobody else has the file; what is being
                        // sent is never cut off: reported as missing, a folder might be "repaired" to an empty one.
                        if (known.length > 0 && !sending && (running().length === 0 || opts.othersHaveNothing?.())) {
                            exhaustedSince ??= Date.now();
                            if (Date.now() - exhaustedSince > exhaustedGraceMs) {
                                throw new Error(
                                    `Blob not found: all ${known.length} known location(s) failed ` +
                                    `(last: ${lastError || 'unknown'}) ${named}`
                                );
                            }
                        } else {
                            exhaustedSince = null;
                        }
                        // Nobody to ask, and no location known that is still to be tried.
                        if (this.p2p.isConnectedToNetwork === false && known.length === 0) {
                            offlineSince ??= Date.now();
                            if (Date.now() - offlineSince > offlineMs) {
                                throw new Error(`Blob not found: ${lastError || 'timeout, no peer connected'} ${named}`);
                            }
                        } else {
                            offlineSince = null;
                        }
                    }
                }
                await Promise.race([abortableSleep(10, signal, 'read'), new Promise<void>((r) => { changed = r; })]);
            }
        } finally {
            for (const a of running()) drop(a);
        }
    }
    registryGet(pk: Uint8Array, opts?: { requireAnswer?: boolean }): Promise<RegistryEntry | undefined> {
        return this.registry.get(pk, opts);
    }

    registryListen(pk: Uint8Array): AsyncIterator<RegistryEntry> {
        throw new Error("Method not implemented.");
    }
    registrySet(entry: RegistryEntry): Promise<void> {
        return this.registry.put(entry, true);
    }
    uploadBlob(blob: Blob): Promise<BlobIdentifier> {
        throw new Error("Method not implemented.");
    }
    pinHash(hash: Uint8Array): Promise<void> {
        throw new Error("Method not implemented.");
    }
    unpinHash(hash: Uint8Array): Promise<void> {
        throw new Error("Method not implemented.");
    }
    streamSubscribe(pk: Uint8Array, afterTimestamp?: number, beforeTimestamp?: number): AsyncIterator<StreamMessage> {
        throw new Error("Method not implemented.");
    }
    streamPublish(msg: StreamMessage): Promise<void> {
        throw new Error("Method not implemented.");
    }
}