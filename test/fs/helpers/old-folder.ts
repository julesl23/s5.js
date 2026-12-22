/**
 * Writes large folders in the OLD form, as beta.57 and earlier do, faults included.
 * Mirrors `_checkAndConvertToSharded`, `put` and `delete` of beta.57 around `OldHAMT`.
 */
import { DirV1Serialiser } from "../../../src/fs/dirv1/serialisation.js";
import { encodeS5, decodeS5 } from "../../../src/fs/dirv1/cbor-config.js";
import type { DirRef, FileRef } from "../../../src/fs/dirv1/types.js";
import { OldHAMT } from "./hamt-beta57.js";
import { World, bytesOf, hex, publish } from "./portal-net.js";

export type Entry = [string, FileRef | DirRef]; // key with prefix, "f:" or "d:"

/**
 * The bytes of a folder blob whose entries are in an old tree. `savedByBeta55`: the last save came
 * from beta.55 or earlier, into a folder that was split already. Those releases kept the header as
 * the Map they had decoded and wrote it back as one, which gives other bytes (T4.14b).
 */
export function oldFolderBytes(
  root: { cid: Uint8Array; totalEntries: number; depth: number },
  hidden: { files?: Map<string, FileRef>; dirs?: Map<string, DirRef> } = {},
  savedByBeta55 = false
): Uint8Array {
  // Inline maps through the small-folder encoder (unchanged since beta.57, see golden-small).
  const inline = decodeS5(
    DirV1Serialiser.serialise({
      magic: "S5.pro",
      header: {},
      dirs: hidden.dirs ?? new Map(),
      files: hidden.files ?? new Map(),
    }).slice(2)
  );
  const asMaps = (v: any): any =>
    v?.constructor === Object ? new Map(Object.entries(v).map(([k, x]) => [k, asMaps(x)])) : v;
  const sharding = { type: "hamt", config: { bitsPerLevel: 5, maxInlineEntries: 1000, hashFunction: 0 }, root };
  const header = new Map([["sharding", savedByBeta55 ? asMaps(sharding) : sharding]]);
  const cbor = encodeS5(["S5.pro", header, inline[2], inline[3]]);
  return new Uint8Array([0x5f, 0x5d, ...cbor]);
}

/** Put these entries into an old tree, in this order, and store it. `limit` is the leaf limit. */
export async function storeOldTree(net: any, entries: Iterable<Entry>, limit = 1000): Promise<{ tree: OldHAMT; cid: Uint8Array; count: number }> {
  const tree = new OldHAMT(net, { bitsPerLevel: 5, maxInlineEntries: limit, hashFunction: 0 });
  let count = 0;
  for (const [key, ref] of entries) {
    await tree.insert(key, ref);
    count++;
  }
  const { hash } = await net.uploadBlob(new Blob([tree.serialise() as BlobPart]));
  return { tree, cid: hash, count };
}

/** Publish the folder at `path` in the old form with exactly these entries. */
export async function writeOldFolder(
  w: World,
  path: string,
  entries: Entry[],
  opts: { limit?: number; totalEntries?: number; hidden?: { files?: Map<string, FileRef>; dirs?: Map<string, DirRef> } } = {}
): Promise<void> {
  const { tree, cid, count } = await storeOldTree(w.net, entries, opts.limit);
  const root = { cid, totalEntries: opts.totalEntries ?? count, depth: await tree.getDepth() };
  await publish(w, path, oldFolderBytes(root, opts.hidden, opts.hidden !== undefined));
}

/** What beta.55 and earlier do: read a split folder as empty and save these files next to its tree. */
export async function saveLikeBeta55(w: World, path: string, files: Record<string, FileRef>): Promise<void> {
  const dir = DirV1Serialiser.deserialise(await bytesOf(w, path));
  const { cid, totalEntries, depth } = dir.header.sharding!.root!;
  const all = new Map([...dir.files, ...Object.entries(files)]);
  await publish(w, path, oldFolderBytes({ cid, totalEntries, depth }, { files: all, dirs: dir.dirs }, true));
}

/** What beta.57 does when the folder at `path` (still small) receives its 1,000th entry. */
export async function splitLikeBeta57(w: World, path: string): Promise<void> {
  const dir = DirV1Serialiser.deserialise(await bytesOf(w, path));
  const entries: Entry[] = [];
  for (const [name, ref] of dir.files) entries.push([`f:${name}`, ref]);
  for (const [name, ref] of dir.dirs) entries.push([`d:${name}`, ref]);
  await writeOldFolder(w, path, entries);
}

/** One beta.57 `put` (value) or `delete` (null) in a folder that is in the old form. */
export async function saveLikeBeta57(w: World, path: string, key: string, value: FileRef | DirRef | null): Promise<void> {
  const decoded = decodeS5((await bytesOf(w, path)).slice(2));
  const sharding = decoded[1].get("sharding");
  const root = sharding.get("root");
  const tree = await OldHAMT.deserialise(w.net.blobs.get(hex(root.get("cid").slice(1)))!, w.net as any);
  let total = root.get("totalEntries");
  if (value) {
    await tree.insert(key, value);
    total++; // also for a replacement, as beta.57 does
  } else if (await tree.delete(key)) {
    total--;
  }
  const { hash } = await w.net.uploadBlob(new Blob([tree.serialise() as BlobPart]));
  const inline = DirV1Serialiser.deserialise(await bytesOf(w, path));
  await publish(
    w,
    path,
    oldFolderBytes({ cid: hash, totalEntries: total, depth: root.get("depth") }, { files: inline.files, dirs: inline.dirs })
  );
}

/** A plain entry with every detail a normal `put` stores. */
export const fileRef = (i: number, extra: Partial<FileRef> = {}): FileRef => ({
  hash: new Uint8Array(32).fill(i % 251),
  size: 1 + (i % 1000),
  media_type: "text/plain",
  timestamp: 1700000000 + i,
  ...extra,
});
export const dirRef = (i: number): DirRef => ({
  link: { type: "mutable_registry_ed25519", publicKey: new Uint8Array(32).fill(1 + (i % 250)) },
  ts_seconds: 1700000000 + i,
});

/** Upload some content and return an entry for it, as a plain `put` would have stored it. */
export async function contentRef(w: World, text: string, extra: Partial<FileRef> = {}): Promise<FileRef> {
  const blob = new Blob([text]);
  const { hash } = await w.net.uploadBlob(blob);
  return { hash: hash.slice(1), size: blob.size, media_type: "text/plain", timestamp: 1700000000, ...extra };
}

/** Add plain entries to a small folder in ONE save (`put` one by one would take minutes). */
export async function plant(w: World, path: string, refs: Iterable<[string, FileRef]>): Promise<void> {
  const uri = await (w.fs as any)._preprocessLocalPath(path);
  const res = await (w.fs as any).runTransactionOnDirectory(uri, async (dir: any) => {
    for (const [name, ref] of refs) dir.files.set(name, ref);
    return dir;
  });
  res.unwrap();
}

/**
 * A folder that has just received its 1,000th entry through an ordinary `put` ("last.txt").
 * `before` runs while it is still small.
 */
export async function makeLarge(w: World, path: string, before?: () => Promise<unknown>): Promise<void> {
  const at = path.lastIndexOf("/");
  await w.fs.createDirectory(path.slice(0, at), path.slice(at + 1));
  await before?.();
  const dir = DirV1Serialiser.deserialise(await bytesOf(w, path));
  const ref = await contentRef(w, "planted");
  const missing = 999 - dir.files.size - dir.dirs.size;
  await plant(w, path, Array.from({ length: missing }, (_, i): [string, FileRef] => [`p${i}.txt`, ref]));
  await w.fs.put(`${path}/last.txt`, "last");
}
