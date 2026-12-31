/**
 * The device's own storage (D5.2, D5.3).
 *
 * `LocalStore` is what a kind of storage has to do: keep items, and check-and-write several of them
 * in ONE step that survives a crash. `LocalState` is what the rest of the module uses: everything
 * encrypted under a key derived from the user's seed, names hidden, and transactions that read,
 * think, and then write only if nothing they read has changed meanwhile.
 *
 * Why not real transactions around everything: an IndexedDB transaction ends as soon as something
 * else is awaited, and signing and hashing are awaited. So the work is done first and the check
 * comes last; if another tab was faster, the work is done again.
 */
import { bytesToHex } from "@noble/hashes/utils";
import type { CryptoImplementation } from "../api/crypto.js";
import type { Env } from "./env.js";
import { S5IndexdClosedError, S5IndexdLocalStorageError, S5IndexdUpdateRequiredError, isS5IndexdLocalStorageError } from "./errors.js";

export interface StoredItem {
  value: Uint8Array;
  /** Another one after every write, also when an item is removed and made again. */
  stamp: string;
}

export interface LocalStore {
  get(key: string): Promise<StoredItem | undefined>;
  keys(prefix: string): Promise<string[]>;
  /**
   * If every item of `expected` still has the stamp given (`undefined`: is not there), do all `writes`
   * (`undefined`: remove). All or nothing, also after a crash; resolves when the writes are on the
   * disk. `false`: something had changed, nothing was written.
   */
  commit(expected: ReadonlyArray<readonly [string, string | undefined]>, writes: ReadonlyArray<readonly [string, Uint8Array | undefined]>): Promise<boolean>;
  close(): Promise<void>;
  /** Remove everything. */
  destroy(): Promise<void>;
}

/** Where stores are kept. The `storage` option of `connect()`. */
export interface LocalStorage {
  readonly kind: "indexeddb" | "directory" | "memory";
  /** `closed` is called if the storage has to be given up: a newer release wants to convert it, or it was removed. */
  open(name: string, closed?: (why: "newer" | "removed") => void): Promise<LocalStore>;
  /** `undefined`: not known. Never asks the user, never waits for one. */
  persistent?(): Promise<boolean | undefined>;
  /** Ask the browser to keep the data. May ask the user, so nobody waits for it. */
  askToPersist?(): void;
}

export class MemoryStore implements LocalStore {
  readonly items = new Map<string, StoredItem>();
  private count = 0;
  async get(key: string) { return this.items.get(key); }
  async keys(prefix: string) { return [...this.items.keys()].filter((k) => k.startsWith(prefix)); }
  async commit(expected: ReadonlyArray<readonly [string, string | undefined]>, writes: ReadonlyArray<readonly [string, Uint8Array | undefined]>) {
    for (const [key, stamp] of expected) if (this.items.get(key)?.stamp !== stamp) return false;
    for (const [key, value] of writes) value === undefined ? this.items.delete(key) : this.items.set(key, { value, stamp: `${++this.count}` });
    return true;
  }
  async close() {}
  async destroy() { this.items.clear(); }
}

/** For tests and short scripts: everything is gone when the process ends. "Saved" means nothing until `flush()` has resolved. */
export function memoryStorage(): LocalStorage {
  const stores = new Map<string, MemoryStore>();
  return {
    kind: "memory",
    async open(name) {
      let s = stores.get(name);
      if (!s) stores.set(name, (s = new MemoryStore()));
      return s;
    },
    persistent: async () => false,
  };
}

/** Node: keep everything in this folder. One process at a time can use it. */
export function directoryStore(path: string): LocalStorage {
  if (typeof path !== "string" || !path) throw new TypeError("directoryStore() needs the path of a folder.");
  return {
    kind: "directory",
    // Loaded only here, so that a browser never meets `node:fs`.
    open: async (name) => (await import("./local-store-node.js")).openFolder(path, name),
    persistent: async () => true,
  };
}

/** The oldest and newest form of what is kept here that this release can use (D5.12 b). */
export const LOCAL_FORMAT = 1;
const FORMAT_KEY = "format";

const NONCE = 24;
/** A name no other call can meet: values of different kinds never mix. */
export type Kind = string;

export interface Tx {
  get<T = any>(kind: Kind, name: string): Promise<T | undefined>;
  bytes(kind: Kind, name: string): Promise<Uint8Array | undefined>;
  put(kind: Kind, name: string, value: unknown): void;
  putBytes(kind: Kind, name: string, value: Uint8Array): void;
  delete(kind: Kind, name: string): void;
  /** Called once the transaction is stored. */
  after(work: () => void): void;
}

export class LocalState {
  /** Items of different accounts of one user are kept apart by this (D5.9, "another Sia account"). */
  private area = "";
  private generation = "";
  private formatStamp: string | undefined;
  private stopped: (() => Error) | undefined;
  private tail: Promise<unknown> = Promise.resolve();

  private readonly nameKey: Uint8Array;

  private constructor(
    private readonly store: LocalStore,
    private readonly key: Uint8Array,
    private readonly crypto: CryptoImplementation,
    private readonly env: Env,
    private readonly onNewer: () => void
  ) {
    this.nameKey = crypto.hashBlake3Sync(new Uint8Array([...key, ...new TextEncoder().encode("names")]));
  }

  /** `onNewer`: a newer release has converted the storage while this tab was open. */
  static async open(store: LocalStore, key: Uint8Array, crypto: CryptoImplementation, env: Env, onNewer: () => void): Promise<LocalState> {
    const state = new LocalState(store, key, crypto, env, onNewer);
    for (;;) {
      const there = await store.get(FORMAT_KEY);
      if (there) {
        const { oldest, generation } = JSON.parse(new TextDecoder().decode(there.value));
        if (oldest > LOCAL_FORMAT) throw new S5IndexdUpdateRequiredError("newer-store");
        state.generation = generation;
        state.formatStamp = there.stamp;
        return state;
      }
      const value = new TextEncoder().encode(JSON.stringify({ oldest: LOCAL_FORMAT, generation: bytesToHex(env.random(8)) }));
      await store.commit([[FORMAT_KEY, undefined]], [[FORMAT_KEY, value]]);
    }
  }

  /** Use the part that belongs to this account. */
  useArea(name: string): void { this.area = name; }
  get areaInUse(): string { return this.area; }

  stop(why: () => Error): void { this.stopped ??= why; }
  check(): void { if (this.stopped) throw this.stopped(); }

  private keyOf(kind: Kind, name: string, area = this.area): string {
    const text = new TextEncoder().encode(`${kind}\0${name}`);
    const all = new Uint8Array(32 + text.length);
    all.set(this.nameKey);
    all.set(text, 32);
    return `${area}/${kind}/${bytesToHex(this.crypto.hashBlake3Sync(all).subarray(0, 16))}`;
  }
  /**
   * Each place has a key of its own. So nothing that is sealed can be copied to another place by somebody who
   * can write to the storage but does not know the key: an app's file over the App Key, for example (SR2).
   * An OLDER value of the same place can still be put back; nothing on the device can prevent that.
   */
  private placeKey(place: string): Uint8Array {
    return this.crypto.hashBlake3Sync(new Uint8Array([...this.key, ...new TextEncoder().encode(`place\0${place}`)]));
  }
  private async seal(place: string, value: Uint8Array): Promise<Uint8Array> {
    const nonce = this.env.random(NONCE);
    const sealed = await this.crypto.encryptXChaCha20Poly1305(this.placeKey(place), nonce, value);
    const out = new Uint8Array(NONCE + sealed.length);
    out.set(nonce);
    out.set(sealed, NONCE);
    return out;
  }
  private async open(place: string, value: Uint8Array): Promise<Uint8Array> {
    try {
      return await this.crypto.decryptXChaCha20Poly1305(this.placeKey(place), value.subarray(0, NONCE), value.subarray(NONCE));
    } catch (e) {
      throw new S5IndexdLocalStorageError("damaged", String(e));
    }
  }

  /** Has a newer release converted the storage, or has the user signed out in another tab? */
  private async checkFormat(): Promise<void> {
    const there = await this.guarded(() => this.store.get(FORMAT_KEY));
    if (there?.stamp === this.formatStamp) return;
    const now = there && JSON.parse(new TextDecoder().decode(there.value));
    if (now && now.generation === this.generation && now.oldest <= LOCAL_FORMAT) {
      this.formatStamp = there.stamp;
      return;
    }
    if (now && now.oldest > LOCAL_FORMAT) {
      if (!this.stopped) this.onNewer();
      this.stop(() => new S5IndexdUpdateRequiredError("newer-tab"));
    } else {
      this.stop(() => new S5IndexdClosedError());
    }
    this.check();
  }
  /** Failures of the storage itself are typed. */
  private async guarded<T>(work: () => Promise<T>): Promise<T> {
    this.check();
    try { return await work(); } catch (e) {
      this.check(); // it was closed underneath us
      if (isS5IndexdLocalStorageError(e)) throw e;
      throw new S5IndexdLocalStorageError("unavailable", String((e as Error)?.message ?? e));
    }
  }

  async get<T = any>(kind: Kind, name: string): Promise<T | undefined> {
    await this.checkFormat();
    const place = this.keyOf(kind, name);
    const item = await this.guarded(() => this.store.get(place));
    return item && JSON.parse(new TextDecoder().decode(await this.open(place, item.value))).v;
  }
  async bytes(kind: Kind, name: string): Promise<Uint8Array | undefined> {
    await this.checkFormat();
    const place = this.keyOf(kind, name);
    const item = await this.guarded(() => this.store.get(place));
    return item && this.open(place, item.value);
  }
  /** All items of a kind. A look at one moment: not part of a transaction. */
  async all<T = any>(kind: Kind, area = this.area): Promise<Array<[name: string, value: T]>> {
    await this.checkFormat();
    const out: Array<[string, T]> = [];
    for (const key of await this.guarded(() => this.store.keys(`${area}/${kind}/`))) {
      const item = await this.guarded(() => this.store.get(key));
      if (!item) continue;
      const { n, v } = JSON.parse(new TextDecoder().decode(await this.open(key, item.value)));
      out.push([n, v]);
    }
    return out;
  }

  /**
   * Read, think, write as one step. `work` may run more than once; what it does outside the
   * transaction belongs into `tx.after`. Transactions of one tab run one after the other, so `work`
   * must not wait for the network, for time, or for another transaction.
   */
  transact<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const run = this.tail.then(() => this.attempt(work));
    this.tail = run.catch(() => {});
    return run;
  }

  private async attempt<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    for (;;) {
      await this.checkFormat();
      const stamps = new Map<string, string | undefined>([[FORMAT_KEY, this.formatStamp]]);
      const seen = new Map<string, Uint8Array | undefined>();
      const writes = new Map<string, Uint8Array | undefined>();
      const after: Array<() => void> = [];
      const read = async (key: string): Promise<Uint8Array | undefined> => {
        if (writes.has(key)) return writes.get(key);
        if (!seen.has(key)) {
          const item = await this.guarded(() => this.store.get(key));
          if (!stamps.has(key)) stamps.set(key, item?.stamp);
          seen.set(key, item && (await this.open(key, item.value)));
        }
        return seen.get(key);
      };
      const tx: Tx = {
        get: async (kind, name) => {
          const b = await read(this.keyOf(kind, name));
          return b && JSON.parse(new TextDecoder().decode(b)).v;
        },
        bytes: (kind, name) => read(this.keyOf(kind, name)),
        put: (kind, name, v) => void writes.set(this.keyOf(kind, name), new TextEncoder().encode(JSON.stringify({ n: name, v }))),
        putBytes: (kind, name, v) => void writes.set(this.keyOf(kind, name), v),
        delete: (kind, name) => void writes.set(this.keyOf(kind, name), undefined),
        after: (w) => void after.push(w),
      };
      const result = await work(tx);
      if (writes.size === 0) { for (const w of after) w(); return result; }
      const sealed: Array<readonly [string, Uint8Array | undefined]> = [];
      for (const [key, value] of writes) sealed.push([key, value && (await this.seal(key, value))]);
      if (await this.guarded(() => this.store.commit([...stamps], sealed))) {
        for (const w of after) w();
        return result;
      }
    }
  }

  /** Remove an account's part. Only for data nobody uses any more. */
  async clearArea(area: string): Promise<void> {
    const keys = await this.guarded(() => this.store.keys(`${area}/`));
    for (let i = 0; i < keys.length; i += 500) await this.guarded(() => this.store.commit([], keys.slice(i, i + 500).map((k) => [k, undefined] as const)));
  }

  async close(): Promise<void> {
    this.stop(() => new S5IndexdClosedError());
    await this.tail;
    await this.store.close().catch(() => {});
  }
  /** Sign-out: everything of this user is removed, and other tabs notice (see `checkFormat`). */
  async destroy(): Promise<void> {
    this.stop(() => new S5IndexdClosedError());
    await this.tail;
    await this.store.destroy();
  }
}
