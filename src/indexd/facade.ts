/**
 * `s5.fs`: an unmodified, private `FS5` behind a proxy (D5.4). The proxy refuses what this version does
 * not have, makes reads fresh, and shows of the API below only what is safe to use. The private
 * instance is watched in three places, so that the path of every folder it touches is known.
 */
import type { S5APIInterface } from "../api/s5.js";
import { FS5 } from "../fs/fs5.js";
import { isS5BlobNotFoundError } from "../identity/errors.js";
import type { S5UserIdentity } from "../identity/identity.js";
import type { IndexdAPI } from "./api.js";
import { S5IndexdUnsupportedError, isS5IndexdLocalStorageError } from "./errors.js";
import { joined, type Folders, type KeySet, type KeysOf, type Tab } from "./folders.js";
import { blobOf, hex } from "./records.js";
import { isRevisionConflict } from "./registry.js";
import type { Blobs } from "./blobs.js";

/** Every public method of `FS5` is in one of these lists; `facade.test.ts` fails if one is added there (T5.1). */
export const MUTATORS = ["put", "delete", "createDirectory", "createFile", "putImage", "createImageGallery", "ensureIdentityInitialized", "repairDirectory"] as const;
export const READERS = ["get", "getMetadata", "list", "getThumbnail", "getImageMetadata", "downloadAndDecryptBlob"] as const;
export const UNSUPPORTED = [
  "getPublicDirectoryKey", "getPublicDirectoryKeyFrom", "readFromPublicDirectory",
  "uploadBlobWithoutEncryption", "uploadBlobEncrypted", "uploadFileEncrypted", "openFileEncrypted", "forgetUpload",
] as const;
/** Not public, but `FS5Advanced` and `BatchOperations` read through them. */
export const INTERNAL_READERS = ["_read", "_loadDirectory"] as const;

/** Calls that change one folder, or nothing. */
const ONE_STEP = ["put", "delete", "createDirectory", "createFile"] as const;

/** FS5 with its private parts. */
interface Inside {
  getKeySet(uri: string, opts?: { fresh?: boolean }): Promise<KeySet>;
  _createDirectory(name: string, parentWriteKey: Uint8Array, opts?: { linkIfPresent?: boolean; path?: string }): Promise<unknown>;
  _deriveKeySetForPath(path: string): Promise<KeySet>;
  _deriveWriteKeyForChildDirectory(parentWriteKey: Uint8Array, name: string): Promise<Uint8Array>;
  _pathLabelFromUri(uri: string): string;
}

/** The private FS5, with folder notes. `keys` is what the rest of the module derives folder keys with. */
export function watchedFS5(api: IndexdAPI, identity: S5UserIdentity, tab: Tab): { fs: FS5; keys: KeysOf } {
  const fs = new FS5(api as S5APIInterface, identity, { directoryCacheTtlMs: 0 });
  const inside = fs as unknown as Inside;
  const { getKeySet, _createDirectory, _deriveKeySetForPath } = inside;
  for (const [name, method] of Object.entries({ getKeySet, _createDirectory, _deriveKeySetForPath, a: inside._deriveWriteKeyForChildDirectory, b: inside._pathLabelFromUri })) {
    if (typeof method !== "function") throw new Error(`FS5 has changed (${name}): src/indexd/facade.ts has to follow`);
  }
  const note = (ks: KeySet, path: string) => { tab.paths.set(hex(ks.publicKey), path); return ks; };
  inside.getKeySet = async function (uri, opts) { return note(await getKeySet.call(this, uri, opts), inside._pathLabelFromUri(uri)); };
  inside._deriveKeySetForPath = async function (path) { return note(await _deriveKeySetForPath.call(this, path), path); };
  const address = async (writeKey: Uint8Array) => hex((await api.crypto.newKeyPairEd25519(writeKey)).publicKey);
  inside._createDirectory = async function (name, parentWriteKey, opts) {
    const parent = tab.paths.get(await address(parentWriteKey));
    if (parent === undefined) throw new Error("Internal error: a folder is being created in one whose path is not known");
    const pk = await address(await inside._deriveWriteKeyForChildDirectory(parentWriteKey, name));
    tab.paths.set(pk, joined(parent, name));
    if (opts?.linkIfPresent) return _createDirectory.call(this, name, parentWriteKey, opts);
    tab.creating.set(pk, (tab.creating.get(pk) ?? 0) + 1);
    try { return await _createDirectory.call(this, name, parentWriteKey, opts); } finally {
      const left = tab.creating.get(pk)! - 1;
      if (left) tab.creating.set(pk, left); else { tab.creating.delete(pk); tab.unproven.delete(pk); }
    }
  };
  // Keys follow from the seed and the path alone, and each needs a signature key to be made: kept in memory.
  const known = new Map<string, Promise<KeySet>>();
  const keys: KeysOf = (path) => {
    let k = known.get(path);
    if (!k) {
      if (known.size > 5000) known.clear();
      k = _deriveKeySetForPath.call(inside, path);
      k.catch(() => known.delete(path));
      known.set(path, k);
    }
    return k;
  };
  return { fs, keys };
}

export interface Watcher {
  /** Rejects once the connection is closed or this tab has been left behind by a newer release. */
  check(): void;
  refresh(opts: { fresh?: boolean; signal?: AbortSignal }): Promise<void>;
  /** Wait about this long; not the same time in every tab. */
  pause(ms: number): Promise<void>;
  /** This device is full: remove copies of about this many bytes. `false`: there is nothing that may go. */
  full(bytes: number): Promise<boolean>;
  /** No call that saves is running in this tab. */
  quiet(): Promise<void>;
  /** After a call that may have changed something. */
  saved(): Promise<void>;
}

/** About how much a call wants to store. */
const sizeOf = (data: any): number => 1024 * 1024 + (Number(data?.byteLength ?? data?.size ?? data?.length) || 0);

export function facade(fs: FS5, api: IndexdAPI, folders: Folders, blobs: Blobs, tab: Tab, watcher: Watcher): FS5 {
  const own = (args: unknown[], method: string) => {
    // Folders of others, named by address, are outside this version.
    if (typeof args[0] === "string" && args[0].startsWith("fs5://")) throw new S5IndexdUnsupportedError(`${method}("fs5://…")`);
  };
  const methods = new Map<string | symbol, unknown>();
  let running = 0;
  /** Around every call that may save. */
  const saving = async <T>(work: () => Promise<T>): Promise<T> => {
    running++;
    try { return await work(); } finally {
      if (--running === 0) await watcher.quiet().catch(() => {});
      await watcher.saved().catch(() => {});
    }
  };
  const unsupported = (name: string) => async () => { throw new S5IndexdUnsupportedError(name); };
  for (const name of UNSUPPORTED) methods.set(name, unsupported(name));
  for (const name of MUTATORS) {
    methods.set(name, async (...args: unknown[]) => {
      watcher.check();
      own(args, name);
      return saving(async () => {
        for (let round = 0; ; round++) {
          try { return await (fs as any)[name](...args); } catch (e) {
            if (isS5IndexdLocalStorageError(e) && e.reason === "full" && round < 5 && (await watcher.full((round + 1) * sizeOf(args[1])))) continue;
            // FS5 gives up after five tries. If several tabs save into one folder, that can happen although
            // nothing is wrong. A refused save has stored nothing, so the call is simply made again.
            if (!isRevisionConflict(e) || round >= 20 || !(ONE_STEP as readonly string[]).includes(name)) throw e;
            await watcher.pause(10 + 20 * Math.min(round, 5));
          }
        }
      });
    });
  }
  const remove = methods.get("delete") as (path: string) => Promise<boolean>;
  methods.set("delete", async (path: string) => {
    if (await remove(path)) return true;
    // "Nothing was there" may only mean that this device has not looked for a while.
    await watcher.refresh({});
    return remove(path);
  });
  for (const name of [...READERS, ...INTERNAL_READERS]) {
    methods.set(name, async (...args: any[]) => {
      watcher.check();
      own(args, name);
      const opts = args.find((a, i) => i > 0 && a && typeof a === "object" && !(a instanceof Uint8Array));
      await watcher.refresh({ fresh: opts?.fresh, signal: opts?.signal });
      return (fs as any)[name](...args);
    });
  }
  methods.set("getThumbnail", async (...args: any[]) => {
    watcher.check();
    own(args, "getThumbnail");
    await watcher.refresh({});
    return saving(() => (fs as any).getThumbnail(...args)); // it may store one
  });
  methods.set("list", async function* (path: string, options?: any) {
    watcher.check();
    own([path], "list");
    await watcher.refresh({ fresh: options?.fresh });
    yield* fs.list(path, options);
  });
  methods.set("repairDirectory", async (path: string) => {
    watcher.check();
    own([path], "repairDirectory");
    await watcher.refresh({ fresh: true });
    const logical = path.split("/").filter(Boolean).join("/");
    const pk = hex((await folders.keys(logical)).publicKey);
    const { st, entry } = await folders.view(blobs.state, pk);
    return saving(async () => { try {
      if (st) {
        // FS5 would read this device's own version, and find nothing to repair.
        try { await folders.absorb(pk); } catch (e) {
          if (!isS5BlobNotFoundError(e)) throw e;
          const done = await folders.overrule(pk);
          if (done) return { repaired: true, path: logical, publicKey: pk, ...done };
        }
      } else if (entry) {
        // Rebuilding a folder that is only out of reach would replace a healthy one.
        await blobs.read(blobOf(entry.entry), { bypassLocal: true }).catch((e) => { if (!isS5BlobNotFoundError(e)) throw e; });
      }
      tab.repairing.add(pk);
      return await fs.repairDirectory(path);
    } finally {
      tab.repairing.delete(pk);
    } });
  });
  const below = {
    crypto: api.crypto,
    ensureInitialized: async () => {},
    downloadBlobAsBytes: (hash: Uint8Array, opts?: any) => { watcher.check(); return api.downloadBlobAsBytes(hash, opts); },
  };
  const limitedApi = new Proxy(below, {
    get: (t, name) => (name in t ? (t as any)[name] : typeof name === "string" && name in api && name !== "then" ? unsupported(`api.${name}`) : undefined),
  });
  // The proxy stands before an EMPTY object, not before `fs`: whoever lists, describes or logs it sees nothing of
  // what `fs` holds, and that includes the user's keys (SR6).
  return new Proxy(Object.create(FS5.prototype) as FS5, {
    get(_, name) {
      if (name === "api") return limitedApi;
      if (name === "identity") return undefined; // it holds the user's keys
      if (methods.has(name)) return methods.get(name);
      const value = (fs as any)[name];
      return typeof value === "function" ? value.bind(fs) : value;
    },
    has: (_, name) => name !== "identity" && name in fs,
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    setPrototypeOf: () => false,
  });
}
