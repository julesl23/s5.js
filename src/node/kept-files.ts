import { CryptoImplementation } from "../api/crypto.js";
import { KeyValueStore } from "../kv/kv.js";
import { areArraysEqual } from "../util/arrays.js";
import { base64UrlNoPaddingEncode } from "../util/base64.js";

const IN_MEMORY = { file: 256 * 1024, total: 16 * 1024 * 1024 };
/** What an entry takes besides its content, roughly: many tiny files count as well. */
const ENTRY_BYTES = 200;
const ON_DEVICE = { file: 32 * 1024, places: 4096 };
/** The device's store is there to save a request: it must not take longer than one. */
const DEVICE_WAIT_MS = 500;
const HASH_BYTES = 32;

/**
 * Small files that were downloaded, kept by their hash: a content never changes under its hash, so nothing
 * here can be out of date. In memory, and on the device in a fixed number of places. The place follows from
 * the hash, and a new file replaces the old one there: that is the limit, without a list of contents that
 * several tabs would have to agree on.
 *
 * Only a cache. Whatever goes wrong with the store, the file is downloaded as if it were not there.
 */
export class KeptFiles {
    private readonly memory = new Map<string, Uint8Array>();
    private held = 0;
    private closed = false;
    /** It has taken too long and has not answered yet: not every download is to wait for it. */
    private storeHangs = false;
    private readonly writing = new Set<Promise<void>>();

    constructor(private readonly crypto: CryptoImplementation, private readonly store: KeyValueStore | undefined) {}

    static place(digest: Uint8Array): Uint8Array {
        const n = ((digest[0] << 8) | digest[1]) % ON_DEVICE.places;
        return new Uint8Array([n >> 8, n & 255]);
    }

    /** The content with this hash (32 bytes), a copy of its own, or `undefined`. */
    async find(digest: Uint8Array): Promise<Uint8Array | undefined> {
        if (this.closed) return undefined;
        const key = base64UrlNoPaddingEncode(digest);
        const held = this.memory.get(key);
        if (held) {
            this.memory.delete(key);
            this.memory.set(key, held); // used last, goes last
            return held.slice();
        }
        const there = await this.fromDevice(digest);
        if (!there || this.closed) return undefined;
        this.hold(key, there);
        return there.slice();
    }

    /** `content` must be what was checked against `digest`. Returns at once. */
    keep(digest: Uint8Array, content: Uint8Array): void {
        if (this.closed) return;
        this.hold(base64UrlNoPaddingEncode(digest), content);
        if (!this.store || content.length > ON_DEVICE.file) return;
        const value = new Uint8Array(HASH_BYTES + content.length);
        value.set(digest);
        value.set(content, HASH_BYTES);
        const write = (async () => this.store!.put(KeptFiles.place(digest), value))().catch(() => {});
        this.writing.add(write);
        void write.then(() => this.writing.delete(write));
    }

    /** Forget everything, for good: nothing is kept afterwards, also not what was being written. */
    async forget(): Promise<void> {
        this.closed = true;
        this.memory.clear();
        this.held = 0;
        await this.empty();
        if (this.writing.size === 0) return;
        await atMost(Promise.all(this.writing), DEVICE_WAIT_MS);
        await this.empty();
    }

    private async empty(): Promise<void> {
        const { store } = this;
        if (!store) return;
        if (store.clear) return store.clear();
        for (let n = 0; n < ON_DEVICE.places; n++) {
            const place = new Uint8Array([n >> 8, n & 255]);
            if (store.delete) await store.delete(place);
            else if (await store.contains(place)) await store.put(place, new Uint8Array());
        }
    }

    private hold(key: string, content: Uint8Array): void {
        if (content.length > IN_MEMORY.file || this.memory.has(key)) return;
        this.memory.set(key, content.slice());
        this.held += content.length + ENTRY_BYTES;
        for (const [oldest, old] of this.memory) {
            if (this.held <= IN_MEMORY.total) break;
            this.memory.delete(oldest);
            this.held -= old.length + ENTRY_BYTES;
        }
    }

    private async fromDevice(digest: Uint8Array): Promise<Uint8Array | undefined> {
        if (!this.store || this.storeHangs) return undefined;
        try {
            const answer = this.store.get(KeptFiles.place(digest));
            const usable = () => { this.storeHangs = false; };
            const value = await atMost(answer, DEVICE_WAIT_MS, () => { this.storeHangs = true; void answer.then(usable, usable); });
            if (!value || value.length < HASH_BYTES || !areArraysEqual(value.slice(0, HASH_BYTES), digest)) return undefined;
            const content = value.slice(HASH_BYTES);
            return areArraysEqual(await this.crypto.hashBlake3(content), digest) ? content : undefined;
        } catch {
            return undefined;
        }
    }
}

/** What `work` gives, or `undefined` if that takes longer than `ms`. */
async function atMost<T>(work: Promise<T>, ms: number, late?: () => void): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([work, new Promise<undefined>((r) => { timer = setTimeout(() => { late?.(); r(undefined); }, ms); })]);
    } finally {
        clearTimeout(timer);
    }
}
