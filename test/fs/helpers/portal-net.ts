/**
 * In-memory portal and registry for the large-folder suites.
 *
 * Three properties of the real stack that simpler mocks lack, and that hid faults:
 * - a download rewrites byte 0 of the address it is GIVEN to 0x1f, as `S5Node` does;
 * - the bytes a download returns are the SAME array every time, as from the blob cache of
 *   `S5APIWithIdentity`: whoever changes them changes them for everybody;
 * - what was written is only visible through what was stored: use `cold()` to check results,
 *   never the instance that wrote.
 */
import { FS5 } from "../../../src/fs/fs5.js";
import { JSCryptoImplementation } from "../../../src/api/crypto/js.js";
import { createRegistryEntry } from "../../../src/registry/entry.js";
import { MockIdentity, hex } from "./revision-mock.js";

export { MockIdentity, hex };

export class PortalNet {
  crypto = new JSCryptoImplementation();
  blobs = new Map<string, Uint8Array>();
  registry = new Map<string, any>();
  /** Digests of blobs that cannot be downloaded. */
  missing = new Set<string>();
  /** Digests in the order they were uploaded / downloaded; registry keys in the order written. */
  uploads: string[] = [];
  downloads: string[] = [];
  sets: string[] = [];
  /** Runs before a registry write is judged (the place where "another tab was first" happens). */
  beforeSet?: (entry: any) => Promise<void>;
  /** Runs before an upload is stored; may throw. */
  beforeUpload?: (bytes: Uint8Array, digest: string) => void | Promise<void>;

  async uploadBlob(blob: Blob): Promise<{ hash: Uint8Array; size: number }> {
    const data = new Uint8Array(await blob.arrayBuffer());
    const digest = await this.crypto.hashBlake3(data);
    await this.beforeUpload?.(data, hex(digest));
    this.blobs.set(hex(digest), data);
    this.uploads.push(hex(digest));
    return { hash: new Uint8Array([0x1e, ...digest]), size: blob.size };
  }

  async downloadBlobAsBytes(hash: Uint8Array): Promise<Uint8Array> {
    if (hash.length === 33) hash[0] = 0x1f;
    const digest = hex(hash.length === 33 ? hash.subarray(1) : hash);
    this.downloads.push(digest);
    const data = this.missing.has(digest) ? undefined : this.blobs.get(digest);
    if (!data) throw new Error("Blob not found: 404 not found");
    return data;
  }

  async registryGet(pk: Uint8Array): Promise<any> {
    const e = this.registry.get(hex(pk));
    return e ? { ...e, data: (e.data as Uint8Array).slice() } : undefined;
  }

  async registrySet(entry: any): Promise<void> {
    await this.beforeSet?.(entry);
    const key = hex(entry.pk);
    const existing = this.registry.get(key);
    if (existing && existing.revision >= entry.revision) throw new Error("Revision number too low");
    this.registry.set(key, { ...entry, data: (entry.data as Uint8Array).slice() });
    this.sets.push(key);
  }

  registryListen(): AsyncIterator<any> {
    return (async function* () {})();
  }
}

export interface World {
  net: PortalNet;
  id: MockIdentity;
  fs: FS5;
  /** A new instance over the same portal and registry: another tab, another device, a reload. */
  cold: () => FS5;
}

export async function boot(): Promise<World> {
  const net = new PortalNet();
  const id = new MockIdentity(7);
  const fs = new FS5(net as any, id as any);
  await fs.ensureIdentityInitialized();
  return { net, id, fs, cold: () => new FS5(net as any, id as any) };
}

/** Registry key (hex) of the folder at `path`, derived, so also for one that cannot be read. */
export async function keyOf(fs: FS5, path: string): Promise<string> {
  return hex((await (fs as any)._deriveKeySetForPath(path)).publicKey);
}

/** Digest of the blob the folder's registry entry points to. */
export async function blobOf(w: World, path: string): Promise<string> {
  return hex(w.net.registry.get(await keyOf(w.fs, path)).data.slice(1, 33));
}

/** The folder's stored bytes. */
export async function bytesOf(w: World, path: string): Promise<Uint8Array> {
  return w.net.blobs.get(await blobOf(w, path))!;
}

/** Publish hand-made bytes as the folder at `path`, one revision up. */
export async function publish(w: World, path: string, bytes: Uint8Array): Promise<void> {
  const ks = await (w.fs as any)._deriveKeySetForPath(path);
  const { hash } = await w.net.uploadBlob(new Blob([bytes as BlobPart]));
  const revision = (w.net.registry.get(hex(ks.publicKey))?.revision ?? 0) + 1;
  const kp = await w.net.crypto.newKeyPairEd25519(ks.writeKey);
  await w.net.registrySet(await createRegistryEntry(kp, hash, revision, w.net.crypto));
}

export async function listAll(fs: FS5, path: string, options?: any): Promise<any[]> {
  const out: any[] = [];
  for await (const e of fs.list(path, options)) out.push(e);
  return out;
}

export const namesOf = async (fs: FS5, path: string, options?: any): Promise<string[]> =>
  (await listAll(fs, path, options)).map((e) => e.name).sort();

/** The error a call fails with; fails the test if it succeeds. */
export async function errorOf(p: Promise<unknown>): Promise<any> {
  let value: unknown;
  try {
    value = await p;
  } catch (e) {
    return e;
  }
  throw new Error(`expected an error, got ${JSON.stringify(value)}`);
}

/** Phrases consumers read as certain absence or as a create race. No new message may use them. */
export const ABSENT_WORDS = /not found|does not exist|path not found|same name/i;

/** Everything of an error that a consumer might log or match. */
export const textOf = (e: any): string => [e?.message, String(e), JSON.stringify(e)].join("\n");
