import { areArraysEqual } from '../util/arrays.js';
import { base64UrlNoPaddingEncode } from '../util/base64.js';
import { bytesToHex, bytesToUtf8 } from '@noble/ciphers/utils';
import { CryptoImplementation, KeyPairEd25519 } from '../api/crypto.js';
import { decodeLittleEndian } from '../util/little_endian.js';
import { deserializeRegistryEntry } from '../registry/entry.js';
import { mkeyEd25519, RECORD_TYPE_REGISTRY_ENTRY, RECORD_TYPE_STORAGE_LOCATION } from '../constants.js';
import { S5RegistryService } from './registry.js';
import * as msgpackr from 'msgpackr';
import { isPlainMsgpack } from '../util/msgpack-check.js';
import { isPrivateAddress } from '../util/private-address.js';
import { debug } from '../util/debug.js';

/**
 * Connection status for the S5 network.
 * - 'connected': At least one peer has completed handshake
 * - 'connecting': At least one peer socket is open but handshake not complete
 * - 'disconnected': No peers or all sockets closed
 */
export type ConnectionStatus = 'connected' | 'connecting' | 'disconnected';

/**
 * A connection whose other end is gone without a word (sleep, another network) stays "open" for a long
 * time. So peers are greeted again now and then: S5 nodes answer every greeting, and browsers have no
 * WebSocket ping. Lost connections are opened again. See docs/development/IMPLEMENTATION_LIVE_CONNECTIONS.md.
 */
export interface P2PTiming {
    /** Without any message for this long a peer is checked. */
    idleMs: number;
    /** The same when something is asked. */
    staleMs: number;
    /** Time to answer a check. */
    answerMs: number;
    tickMs: number;
    /** Time for connecting and the handshake. */
    openMs: number;
    /** First pause before opening again; it doubles up to `maxRetryMs`, or `maxRetryNeverMs` for a peer that never answered. */
    retryMs: number;
    maxRetryMs: number;
    maxRetryNeverMs: number;
    /** A connection that lived this long starts the pauses anew. */
    stableMs: number;
    /** Questions younger than this are asked again on a new connection. */
    askAgainMs: number;
    /** After publishing, time until it is checked that it has arrived. */
    confirmMs: number;
    /** How long a read waits for a lost connection to come back. */
    comebackMs: number;
}

/** Published entries kept until a peer has handled them. */
const MAX_UNCONFIRMED = 1000;
const MAX_RECENT_QUESTIONS = 200;
/** `reconnect()` within this time after a loss comes from a listener that was told of it. */
const LISTENER_MS = 100;

/** A timer that does not keep a Node process alive. */
function later(run: () => void, ms: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(run, ms);
    (timer as any)?.unref?.();
    return timer;
}

/** What is known about a peer's address, over all connections to it. */
interface Address {
    /** Failed attempts in a row. */
    failed: number;
    /** The handshake succeeded at least once. */
    answered: boolean;
    /** It has failed while another peer was connected, so the network was there, and has never answered: nobody is there. */
    absent?: boolean;
    /** It has handled everything published up to this number. */
    confirmed: number;
    timer?: ReturnType<typeof setTimeout>;
}

export class P2P {
    readonly timing: P2PTiming = {
        idleMs: 60000, staleMs: 20000, answerMs: 5000, tickMs: 15000, openMs: 15000, retryMs: 1000, maxRetryMs: 60000,
        maxRetryNeverMs: 300000, stableMs: 30000, askAgainMs: 10000, confirmMs: 1000, comebackMs: 3000,
    };
    crypto!: CryptoImplementation;
    keyPair!: KeyPairEd25519;
    nodePubKey!: Uint8Array;
    peers: Map<string, WebSocketPeer> = new Map();
    registry!: S5RegistryService;

    // Connection state management
    private connectionListeners: Set<(status: ConnectionStatus) => void> = new Set();
    private initialPeerUris: string[] = [];
    private reconnectLock: boolean = false;
    private closed = false;
    private readonly retries = new Map<string, Address>();
    private lostAt = -Infinity;
    private makingSure?: Promise<void>;
    private ticker?: ReturnType<typeof setTimeout>;
    private questions: Array<{ message: Uint8Array; at: number }> = [];
    /** Counts what is published, to know what was sent before a check. */
    private published = 0;
    private readonly unconfirmed = new Map<string, { message: Uint8Array; n: number }>();
    private confirmTimer?: ReturnType<typeof setTimeout>;

    public get isConnectedToNetwork(): boolean {
        for (const [_, peer] of this.peers) {
            if (peer.isConnected) return true;
        }
        return false;
    };

    /**
     * Get the current connection status to the S5 network.
     * @returns 'connected' if at least one peer has completed handshake,
     *          'connecting' if at least one peer socket is open but handshake not complete,
     *          'disconnected' if no peers or all sockets closed
     */
    getConnectionStatus(): ConnectionStatus {
        // Check if any peer is fully connected (handshake complete)
        if (this.isConnectedToNetwork) {
            return 'connected';
        }

        // Check if any peer is in the process of connecting
        for (const peer of this.peers.values()) {
            const state = peer.socket.readyState;
            // WebSocket.CONNECTING = 0, WebSocket.OPEN = 1
            if (state === 0 || state === 1) {
                return 'connecting';
            }
        }

        return 'disconnected';
    }

    public static async create(crypto: CryptoImplementation) {
        const p2p = new P2P();
        p2p.crypto = crypto;
        p2p.keyPair = await crypto.newKeyPairEd25519(crypto.generateSecureRandomBytes(32));
        p2p.nodePubKey = p2p.keyPair.publicKey;
        return p2p;
    }

    connectToNode(uri: string) {
        // Store URI for reconnection
        if (!this.initialPeerUris.includes(uri)) {
            this.initialPeerUris.push(uri);
        }
        if (this.closed || this.peers.has(uri)) return;
        this.watch();
        this.open(uri, Promise.resolve(this.keyPair));
    }

    private open(uri: string, keyPair: Promise<KeyPairEd25519>, again = false): void {
        const ws = new WebSocket(uri);
        ws.binaryType = 'arraybuffer';
        this.peers.set(uri, new WebSocketPeer(ws, this, uri, keyPair, again));
    }

    retryOf(uri: string): Address {
        let r = this.retries.get(uri);
        if (!r) this.retries.set(uri, (r = { failed: 0, answered: false, confirmed: 0 }));
        return r;
    }

    /** `peer` is gone, or an attempt has failed: open it again after a pause. */
    lost(peer: WebSocketPeer): void {
        const wasConnected = peer.isConnected;
        peer.end();
        if (this.closed || this.peers.get(peer.uri) !== peer) return;
        if (wasConnected) {
            this.lostAt = Date.now();
            this.registry?.connectionLost();
        }
        const r = this.retryOf(peer.uri);
        if (peer.connectedAt && Date.now() - peer.connectedAt >= this.timing.stableMs) r.failed = 0;
        // While no peer is connected a failure says nothing: the device may just not be online yet.
        if (!r.answered && this.isConnectedToNetwork) r.absent = true;
        const longest = r.answered ? this.timing.maxRetryMs : this.timing.maxRetryNeverMs;
        const pause = Math.min(longest, this.timing.retryMs * 2 ** Math.min(r.failed++, 20));
        clearTimeout(r.timer);
        r.timer = later(() => this.openAgain(peer), pause / 2 + Math.random() * (pause / 2));
        // Attempts are not reported: an app that reconnects on 'disconnected' would do so at each of them.
        // Last, because a listener may call `reconnect()` or `close()`.
        if (wasConnected || !peer.again) this.notifyConnectionChange();
    }

    private openAgain(peer: WebSocketPeer): void {
        const r = this.retryOf(peer.uri);
        clearTimeout(r.timer);
        r.timer = undefined;
        if (this.closed || this.peers.get(peer.uri) !== peer) return;
        // A key of its own: S5 nodes forget a client's id when its OLD connection finally ends, and a new one
        // under the same id would get no more news.
        this.open(peer.uri, this.crypto.newKeyPairEd25519(this.crypto.generateSecureRandomBytes(32)), true);
    }

    /** The handshake is done. */
    connected(peer: WebSocketPeer): void {
        if (this.closed || this.peers.get(peer.uri) !== peer) return peer.end();
        const r = this.retryOf(peer.uri);
        r.answered = true;
        r.absent = false;
        for (const { message, n } of this.unconfirmed.values()) if (n > r.confirmed) peer.send(message);
        const now = Date.now();
        for (const q of this.questions) if (now - q.at < this.timing.askAgainMs) peer.send(q.message);
        void this.confirmPublished(peer);
        this.notifyConnectionChange();
        this.registry?.connectionOpened(peer.uri);
    }

    /**
     * The peers news could come from within a moment: those connected, and those that may be soon, because they
     * were there before or because nothing shows yet that nobody is there.
     */
    expected(): string[] {
        return [...this.peers.values()].filter(({ isConnected, uri }) => {
            const r = this.retries.get(uri);
            return isConnected || !r?.absent;
        }).map((p) => p.uri);
    }

    /** Ask every connected peer; returns how many were asked (0 = nobody could answer). */
    ask(message: Uint8Array): number {
        const now = Date.now();
        this.questions = this.questions.filter((q) => now - q.at < this.timing.askAgainMs).slice(-MAX_RECENT_QUESTIONS + 1);
        this.questions.push({ message, at: now });
        let asked = 0;
        for (const peer of this.peers.values()) {
            if (!peer.isConnected) continue;
            peer.send(message);
            asked++;
            this.checkIfQuiet(peer, this.timing.staleMs);
        }
        return asked;
    }

    /** Send the newest entry of `key` to all peers, and to each again on new connections until it has handled it. */
    publish(key: string, message: Uint8Array): void {
        this.unconfirmed.delete(key);
        this.unconfirmed.set(key, { message, n: ++this.published });
        if (this.unconfirmed.size > MAX_UNCONFIRMED) this.unconfirmed.delete(this.unconfirmed.keys().next().value!);
        for (const peer of this.peers.values()) if (peer.isConnected) peer.send(message);
        this.confirmTimer ??= later(() => {
            this.confirmTimer = undefined;
            for (const peer of this.peers.values()) if (peer.isConnected) void this.confirmPublished(peer);
        }, this.timing.confirmMs);
    }

    private async confirmPublished(peer: WebSocketPeer): Promise<void> {
        const upTo = this.published;
        if (!(await peer.greet())) return;
        const r = this.retryOf(peer.uri);
        r.confirmed = Math.max(r.confirmed, upTo);
        // Kept for the peers that were there once; one that never answered gets what is left when it comes.
        const all = Math.min(...[...this.retries.values()].filter((a) => a.answered).map((a) => a.confirmed));
        for (const [key, { n }] of this.unconfirmed) if (n <= all) this.unconfirmed.delete(key);
    }

    /**
     * Has a peer handled everything sent so far? A greeting sent after a question and answered shows that the
     * question was handled: the "I do not have it" that S5 has no message for.
     */
    async answered(): Promise<boolean> {
        const peers = [...this.peers.values()].filter((p) => p.isConnected);
        return new Promise((resolve) => {
            let open = peers.length;
            if (open === 0) resolve(false);
            for (const p of peers) {
                void p.greet().then((ok) => {
                    if (ok) resolve(true);
                    else if (--open === 0) resolve(false);
                });
            }
        });
    }

    /** If nothing was heard for a while, find out whether anybody is there; a lost connection gets a moment to come back. */
    async makeSure(): Promise<void> {
        const connected = [...this.peers.values()].filter((p) => p.isConnected);
        const now = Date.now();
        if (connected.length === 0) {
            if (now - this.lostAt < this.timing.comebackMs) await this.comeback(this.lostAt);
            return;
        }
        if (connected.some((p) => now - p.lastHeard < this.timing.staleMs)) return;
        // One check for all who ask at the same time: each greeting costs the peer a signature.
        await (this.makingSure ??= (async () => {
            if (!(await this.answered())) await this.comeback();
        })().finally(() => (this.makingSure = undefined)));
    }

    /** Wait a moment for a connection. */
    async comeback(since = Date.now()): Promise<boolean> {
        const end = since + this.timing.comebackMs;
        while (!this.isConnectedToNetwork && !this.closed && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
        return this.isConnectedToNetwork;
    }

    private checkIfQuiet(peer: WebSocketPeer, ms: number): void {
        if (peer.isConnected && !peer.checking && Date.now() - peer.lastHeard >= ms) void peer.greet();
    }

    private watch(): void {
        if (this.ticker !== undefined) return;
        this.ticker = setInterval(() => {
            for (const peer of this.peers.values()) this.checkIfQuiet(peer, this.timing.idleMs);
        }, this.timing.tickMs);
        (this.ticker as any)?.unref?.();
        (globalThis as any).addEventListener?.('online', this.networkChanged);
        (globalThis as any).document?.addEventListener?.('visibilitychange', this.shown);
    }

    /** Check what is connected and open now what is waiting. */
    private readonly networkChanged = (): void => {
        for (const r of this.retries.values()) r.absent = false; // it may be reachable from here
        for (const peer of [...this.peers.values()]) {
            // Also if another check is under way: its answer may be from before the change.
            if (peer.isConnected) void peer.greet();
            if (this.retries.get(peer.uri)?.timer !== undefined) this.openAgain(peer);
        }
    };

    private readonly shown = (): void => {
        if ((globalThis as any).document?.visibilityState !== 'visible') return;
        if (!this.isConnectedToNetwork) return this.networkChanged();
        for (const peer of this.peers.values()) this.checkIfQuiet(peer, this.timing.staleMs);
    };

    /** Close all connections for good. */
    close(): void {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this.ticker);
        clearTimeout(this.confirmTimer);
        (globalThis as any).removeEventListener?.('online', this.networkChanged);
        (globalThis as any).document?.removeEventListener?.('visibilitychange', this.shown);
        for (const r of this.retries.values()) clearTimeout(r.timer);
        for (const peer of this.peers.values()) peer.end();
        this.notifyConnectionChange();
    }

    blobLocations: Map<string, StorageLocation[]> = new Map();
    /**
     * May a peer name an address inside this machine or its own network as the place to fetch a blob
     * from? Off unless the app switches it on (`S5.create({ allowPrivateDownloadAddresses: true })`).
     */
    allowPrivateLocations = false;

    sendHashRequest(hash: Uint8Array, types: number[]) {
        const hashQueryPayload = msgpackr.pack([
            protocolMethodHashQuery,
            hash,
            types,
        ]).subarray(1);
        this.ask(hashQueryPayload);
    }

    addStorageLocation(
        hash: Uint8Array,
        location: StorageLocation,
    ): void {
        // Any peer can send such a record, signed with any key, for any blob. So: only web addresses
        // (the address is fetched later, and `fetch` reads more than the web), each one once, and a
        // limit on how much is remembered.
        const url = location.parts[0];
        if (!isWebAddress(url)) return;
        // Not the machine itself and not its own network, unless the app has said so.
        if (!this.allowPrivateLocations && isPrivateAddress(url)) return;
        const key = base64UrlNoPaddingEncode(hash);
        const array: StorageLocation[] = this.blobLocations.get(key) ?? [];
        const known = array.findIndex((l) => l.type === location.type && l.parts[0] === url);
        // Told about last, forgotten last: also a record that is told again.
        if (known >= 0) array.splice(known, 1);
        array.push(location);
        if (array.length > LOCATIONS_PER_BLOB) array.shift();
        // Told about last, forgotten last.
        this.blobLocations.delete(key);
        this.blobLocations.set(key, array);
        if (this.blobLocations.size > BLOBS_WITH_LOCATIONS) {
            for (const oldest of this.blobLocations.keys()) { this.blobLocations.delete(oldest); break; }
        }
    }

    /**
     * Subscribe to connection status changes.
     * @param callback Called when connection status changes. Also called immediately with current status.
     * @returns Unsubscribe function
     */
    onConnectionChange(callback: (status: ConnectionStatus) => void): () => void {
        this.connectionListeners.add(callback);

        // Call immediately with current status
        try {
            callback(this.getConnectionStatus());
        } catch (error) {
            // Ignore errors from listener during initial call
        }

        // Return unsubscribe function
        return () => {
            this.connectionListeners.delete(callback);
        };
    }

    /**
     * Notifies all connection listeners of the current connection status.
     */
    notifyConnectionChange(): void {
        const status = this.getConnectionStatus();
        for (const listener of this.connectionListeners) {
            try {
                listener(status);
            } catch (error) {
                // Isolate listener errors - don't break other listeners
            }
        }
    }

    /**
     * Force reconnection to the S5 network.
     * Closes all existing connections and re-establishes them.
     * @throws Error if reconnection fails after 10 second timeout
     */
    async reconnect(): Promise<void> {
        // Prevent concurrent reconnection attempts
        if (this.reconnectLock) {
            // Wait for existing reconnect to complete
            while (this.reconnectLock) {
                await new Promise(r => setTimeout(r, 50));
            }
            return;
        }

        this.reconnectLock = true;
        try {
            // Called by a listener that has just been told of a loss: the next attempt is planned already, with a
            // pause. Otherwise all apps that do this would come back at once after a restart of the peer.
            const planned = Date.now() - this.lostAt < LISTENER_MS && [...this.retries.values()].some((r) => r.timer !== undefined);
            if (!planned) {
                this.openAllAnew();
                this.notifyConnectionChange(); // Now 'connecting'
            }

            // Wait for connection with 10s timeout
            const timeout = 10000;
            const start = Date.now();
            while (!this.isConnectedToNetwork) {
                if (this.closed) throw new Error('The connection was closed for good');
                if (Date.now() - start > timeout) {
                    throw new Error('Reconnection timeout: failed to connect within 10 seconds');
                }
                await new Promise(r => setTimeout(r, 100));
            }
        } finally {
            this.reconnectLock = false;
        }
    }

    private openAllAnew(): void {
        // Close all existing sockets
        for (const peer of this.peers.values()) {
            peer.end();
        }
        this.peers.clear();
        this.registry?.connectionLost();
        for (const r of this.retries.values()) {
            clearTimeout(r.timer);
            r.timer = undefined;
            r.absent = false;
        }

        // Reconnect to all initial peers
        if (this.closed) return;
        for (const uri of this.initialPeerUris) {
            this.open(uri, this.crypto.newKeyPairEd25519(this.crypto.generateSecureRandomBytes(32)));
        }
    }
}

interface StorageLocation {
    nodePubKey: Uint8Array, type: number; parts: string[]; expiry: number;
}

/** A blob keeps at most this many records of where it can be fetched: the newest. */
const LOCATIONS_PER_BLOB = 32;
/** Records are remembered for at most this many blobs: those told about last. */
const BLOBS_WITH_LOCATIONS = 10000;

function isWebAddress(url: unknown): url is string {
    if (typeof url !== 'string') return false;
    try {
        const { protocol } = new URL(url);
        return protocol === 'https:' || protocol === 'http:';
    } catch {
        return false;
    }
}

/**
 * Decode what a peer sent. The bytes are checked first: the decoder's native part ends the process
 * on a text whose stated length lies outside the message (see `isPlainMsgpack`).
 */
/** One byte and then `rest`. (Spreading a message of some MiB into a list of numbers costs 30 times its size.) */
function prefixed(first: number, rest: Uint8Array): Uint8Array {
    const out = new Uint8Array(rest.length + 1);
    out[0] = first;
    out.set(rest, 1);
    return out;
}

function unpackFromPeer(bytes: Uint8Array): any {
    if (!isPlainMsgpack(bytes)) throw new Error('Message from a peer is not well-formed MessagePack');
    return msgpackr.unpack(bytes);
}

const protocolMethodHandshakeOpen = 1;
const protocolMethodHandshakeDone = 2;
const protocolMethodHashQuery = 4;
const protocolMethodSignedMessage = 10;

class WebSocketPeer {
    displayName: string;
    nodePubKey!: Uint8Array;
    isConnected: boolean = false;
    p2p: P2P;
    /** When the last message came, and when the handshake was done. */
    lastHeard = Date.now();
    connectedAt = 0;
    private ended = false;
    /** Greetings without an answer yet, by their challenge. */
    private readonly greetings = new Map<string, (answered: boolean) => void>();
    private readonly openTimer: ReturnType<typeof setTimeout>;

    get checking(): boolean { return this.greetings.size > 0; }

    constructor(
        public socket: WebSocket,
        p2p: P2P,
        readonly uri: string,
        private readonly keyPair: Promise<KeyPairEd25519>,
        /** Opened again by itself, not by the app. */
        readonly again = false,
    ) {
        this.p2p = p2p;
        this.displayName = socket.url;
        this.openTimer = later(() => { if (!this.isConnected) this.p2p.lost(this); }, p2p.timing.openMs);
        socket.onmessage = (event) => {
            this.lastHeard = Date.now();
            // What a peer sends must never end the program. A message that cannot be read, or whose
            // signature is wrong, is dropped; left unhandled, the rejection ends a Node process.
            // Text frames first: they arrive as strings whatever `binaryType` says, and
            // `new Uint8Array("9999…")` throws here, outside of everything that catches.
            const data: unknown = event.data;
            let bytes: Uint8Array;
            try {
                if (typeof data === 'string') throw new Error('a text frame');
                bytes = new Uint8Array(data as ArrayBuffer);
            } catch (e) {
                debug.node('message from %s dropped: %s', this.displayName, (e as Error)?.message ?? e);
                return;
            }
            this.onmessage(bytes).catch((e) => {
                debug.node('message from %s dropped: %s', this.displayName, (e as Error)?.message ?? e);
            });
        };
        socket.onopen = () => {
            void this.greet();
        };
        socket.onclose = () => this.p2p.lost(this);
        socket.onerror = () => this.p2p.lost(this);
    }

    /**
     * Send a greeting; true once it is answered. False: not in time, or the connection is gone.
     */
    async greet(): Promise<boolean> {
        // TODO Re-implement handshake and include URI used to connect to node in challenge
        const challenge = this.p2p.crypto.generateSecureRandomBytes(64);
        const id = bytesToHex(challenge.slice(0, 31));
        const answer = new Promise<boolean>((resolve) => this.greetings.set(id, resolve));
        challenge.set((await this.keyPair).publicKey, 31);
        if (this.ended) return false;
        this.send(msgpackr.pack([protocolMethodHandshakeOpen, challenge]).subarray(1));
        // The first greeting has the whole time for opening.
        if (this.isConnected) this.waitForAnswer(id);
        return answer;
    }

    /**
     * Decides only at the second look. The answer may be waiting behind the first timer: the device slept,
     * the page was busy, or timers of hidden tabs run once a minute. If the timer was late, the second look
     * comes after the whole time again; not later still, or a dead connection would never be found in a hidden tab.
     */
    private waitForAnswer(id: string): void {
        const { answerMs } = this.p2p.timing;
        const from = Date.now();
        later(() => {
            const late = Date.now() - from > 1.2 * answerMs;
            later(() => this.unanswered(id, from), late ? answerMs : answerMs / 10);
        }, answerMs);
    }

    private unanswered(id: string, from: number): void {
        const settle = this.greetings.get(id);
        if (!settle) return;
        if (this.lastHeard < from) return this.p2p.lost(this);
        this.greetings.delete(id);
        settle(false);
        // It said something, but not this: busy, or gone just after. Asked until it answers or is silent.
        if (!this.checking) void this.greet();
    }

    /** Close it and forget it; nothing it says counts any more. */
    end(): void {
        if (this.ended) return;
        this.ended = true;
        this.isConnected = false;
        clearTimeout(this.openTimer);
        this.socket.onopen = this.socket.onmessage = this.socket.onclose = null;
        this.socket.onerror = () => {}; // `ws` throws an error nobody listens to
        for (const settle of this.greetings.values()) settle(false);
        this.greetings.clear();
        try { this.socket.close(); } catch { /* it never opened */ }
        // `ws` waits 30 s for the other side to agree, and keeps the process alive that long.
        later(() => (this.socket as any).terminate?.(), 1000);
    }

    async onmessage(data: Uint8Array) {
        if (data[0] === protocolMethodHandshakeOpen) {
            const msg = unpackFromPeer(prefixed(0x91, data.subarray(1)));
            const challengeResponse = msgpackr.pack([
                protocolMethodHandshakeDone,
                msg[0],
                3,
                0
            ]).subarray(1);
            await this.sendSigned(challengeResponse);
        } else if (data[0] === RECORD_TYPE_STORAGE_LOCATION) {
            const hash = data.subarray(1, 34);
            const type = data[34];
            const expiry = decodeLittleEndian(data.subarray(35, 39));
            const partCount = data[39];
            let cursor = 40;
            let parts: string[] = [];
            for (let i = 0; i < partCount; i++) {
                const length = decodeLittleEndian(data.subarray(cursor, cursor + 2));
                cursor += 2;
                parts.push(bytesToUtf8(data.subarray(cursor, cursor + length)));
                cursor += length;
            }
            cursor++;
            const publicKey = data.subarray(cursor, cursor + 33);
            const signature = data.subarray(cursor + 33);
            if (publicKey[0] != mkeyEd25519) {
                throw new Error(`Public key type ${publicKey[0]} not supported`);
            }
            const isValid = await this.p2p.crypto.verifyEd25519(
                publicKey.subarray(1), data.subarray(0, cursor), signature,
            );
            if (isValid !== true) {
                throw new Error(`Invalid signature found in storage location record`);
            }
            this.p2p.addStorageLocation(hash, {
                nodePubKey: publicKey, type, parts, expiry
            });

        } else if (data[0] === RECORD_TYPE_REGISTRY_ENTRY) {
            const entry = deserializeRegistryEntry(data);
            await this.p2p.registry.putFromPeer(entry, this.uri);
        } else if (data[0] === protocolMethodSignedMessage) {
            const msg = unpackFromPeer(prefixed(0x94, data));
            const nodePublicKey: Uint8Array = msg[1];
            const signature: Uint8Array = msg[2];
            const message: Uint8Array = msg[3];

            const isValid = await this.p2p.crypto.verifyEd25519(nodePublicKey.subarray(1), message, signature);
            if (isValid !== true) {
                throw new Error(`Invalid signature found in signed p2p message`);
            }
            const method = message[0];

            if (method === protocolMethodHandshakeDone) {
                const challengeResponse = unpackFromPeer(prefixed(0x93, message.subarray(0, 68)));
                if (this.ended) return;
                const id = bytesToHex(challengeResponse[1].slice(0, 31));
                const settle = this.greetings.get(id);
                if (!settle || !areArraysEqual((await this.keyPair).publicKey, challengeResponse[1].subarray(31))) {
                    if (this.isConnected) return; // answered after its time
                    throw new Error(`Invalid challenge found in p2p handshake`);
                }
                this.greetings.delete(id);
                if (!this.isConnected && !this.ended) {
                    this.nodePubKey = nodePublicKey;
                    this.isConnected = true;
                    this.connectedAt = Date.now();
                    clearTimeout(this.openTimer);
                    this.p2p.connected(this);
                }
                settle(true);
            }

        }

    }
    async sendSigned(message: Uint8Array) {
        const keyPair = await this.keyPair;
        const signature = await this.p2p.crypto.signEd25519(keyPair, message);
        const signedMessage = msgpackr.pack([
            protocolMethodSignedMessage,
            keyPair.publicKey,
            signature,
            message,
        ]).subarray(1);
        this.send(signedMessage);
    }

    send(data: Uint8Array) {
        if (!this.ended) this.socket.send(data);
    }
}
