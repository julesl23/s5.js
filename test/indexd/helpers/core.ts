/** One device without FS5: storage, index, blobs, on a fake indexer. For the tests of the lower layers. */
import { blake3 } from "@noble/hashes/blake3";
import type { CryptoImplementation } from "../../../src/api/crypto.js";
import { Blobs } from "../../../src/indexd/blobs.js";
import { SMALL_PROFILE } from "../../../src/indexd/assumed.js";
import { LocalState, memoryStorage, type LocalStorage } from "../../../src/indexd/local-store.js";
import type { SiaPort } from "../../../src/indexd/port.js";
import { encodeBlobRecord, hex } from "../../../src/indexd/records.js";
import { BoundedPort, Sync, type SyncOptions } from "../../../src/indexd/sync.js";
import { fastCrypto } from "./fast-crypto.js";
import { FakeIndexer } from "./fake-indexer.js";
import { TestSurroundings, VirtualClock } from "./virtual-clock.js";

export const bytes = (n: number, fill = 1) => new Uint8Array(n).fill(fill);
export const text = (s: string) => new TextEncoder().encode(s);
export const hashOf = (b: Uint8Array) => hex(blake3(b));
export const failure = (p: Promise<unknown>): Promise<any> => p.then(() => undefined, (e) => e);
export const KEY = "aa".repeat(32);

export function world() {
  const clock = new VirtualClock();
  const indexer = new FakeIndexer(clock);
  return { clock, indexer, run: <T>(p: Promise<T>) => clock.run(p) };
}
export type World = ReturnType<typeof world>;

export async function device(w: World, name: string, opts: { storage?: LocalStorage; seed?: number; appKey?: string; surroundings?: TestSurroundings; crypto?: CryptoImplementation; sync?: SyncOptions; cacheMax?: number; tab?: string; maxLines?: number } = {}) {
  const surroundings = opts.surroundings ?? new TestSurroundings(w.clock);
  const env = surroundings.env();
  const crypto = opts.crypto ?? fastCrypto;
  const appKey = opts.appKey ?? KEY;
  w.indexer.open(name, w.indexer.user("u"), appKey);
  const raw: SiaPort = w.indexer.port(appKey, name, surroundings);
  const storage = opts.storage ?? memoryStorage();
  const state = await LocalState.open(await storage.open("s"), bytes(32, opts.seed ?? 7), crypto, env, () => {});
  state.useArea(appKey.slice(0, 8));
  const port = new BoundedPort(env, { get: async () => raw }, opts.maxLines);
  const sync = new Sync(state, port, crypto, env, undefined, undefined, opts.sync);
  const blobs = new Blobs(state, sync, crypto, env, opts.tab ?? name, opts.cacheMax ?? 128 * 1024 * 1024);
  /** Store blobs in the account directly, as an upload would. Answers the object IDs. */
  const store = async (...data: Uint8Array[]) => {
    const sent = await raw.send(data.map((d) => ({ data: d, metadata: encodeBlobRecord(blake3(d), d.length) })), SMALL_PROFILE);
    for (const o of sent) await raw.pin(o);
    return sent.map((o) => o.id);
  };
  return { name, surroundings, env, raw, storage, state, port, sync, blobs, store, crypto };
}
export type Device = Awaited<ReturnType<typeof device>>;
