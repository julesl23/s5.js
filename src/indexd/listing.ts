/**
 * Reading and comparing folder listings, small and large, from their bytes.
 *
 * A folder with 1,000 entries or more keeps them in a tree of blobs (`src/fs/hamt/hamt.ts`). Parts
 * with the same hash in both versions are the same: they are skipped and never fetched, because the
 * account may have removed them by then (R6-26). For that the tree's nodes are needed, which `HAMT`
 * keeps to itself; `treeOf` reaches for them, and `listing.test.ts` fails if they change (risk 8).
 */
import { DirV1Serialiser, MAGIC_SMALL_FOLDER } from "../fs/dirv1/serialisation.js";
import type { DirRef, DirV1, FileRef } from "../fs/dirv1/types.js";
import { HAMT } from "../fs/hamt/hamt.js";
import type { TreeChild, TreeNode } from "../fs/hamt/types.js";
import { FolderEntries, isLargeFolder } from "../fs/large-folder.js";
import { decryptMutableBytes, encryptMutableBytes } from "../encryption/mutable.js";
import type { CryptoImplementation } from "../api/crypto.js";
import { hex, unhex } from "./records.js";

export type Ref = FileRef | DirRef;
/** `f:<name>` or `d:<name>`. */
export type EntryKey = string;
export interface Change { key: EntryKey; before?: Ref; after?: Ref }
/** Gives the bytes of a part; throws if it cannot. */
export type Parts = (hash: string) => Promise<Uint8Array>;

/** A part that is not on this device. Whoever may wait for the network fetches it and starts again. */
export class MissingPart extends Error {
  constructor(readonly hash: string) { super(`a part of a folder is not on this device: ${hash}`); }
}

export const emptyFolder = (): DirV1 => ({ magic: MAGIC_SMALL_FOLDER, header: {}, dirs: new Map(), files: new Map() });

export async function decodeListing(bytes: Uint8Array, key: Uint8Array | undefined, crypto: CryptoImplementation): Promise<DirV1> {
  if (bytes[0] === 0x8d) {
    if (!key) throw new Error("the listing is encrypted, and there is no key for it");
    bytes = await decryptMutableBytes(bytes, key, crypto);
  }
  return DirV1Serialiser.deserialise(bytes);
}
export async function encodeListing(dir: DirV1, key: Uint8Array | undefined, crypto: CryptoImplementation): Promise<Uint8Array> {
  const bytes = DirV1Serialiser.serialise(dir);
  return key ? encryptMutableBytes(bytes, key, crypto) : bytes;
}

const reader = (parts: Parts) => ({
  uploadBlob: async (): Promise<never> => { throw new Error("this listing is only read"); },
  downloadBlobAsBytes: (hash: Uint8Array) => parts(hex(hash.subarray(hash.length - 32))),
});
const partOf = (cid: Uint8Array) => hex(cid.subarray(cid.length - 32));

/** The inside of a tree. */
interface Tree { root: TreeNode; load(child: TreeChild & { type: "node" }, depth: number): Promise<TreeNode> }
async function treeOf(dir: DirV1, parts: Parts): Promise<Tree> {
  const tree = (await HAMT.deserialise(await parts(partOf(dir.header.sharding!.root!.cid)), reader(parts))) as unknown as Tree;
  if (!tree.root || !Array.isArray(tree.root.children) || typeof tree.load !== "function") throw new Error("HAMT has changed: src/indexd/listing.ts has to follow");
  return tree;
}

/** One entry by name, wherever it is kept. */
export async function entryOf(dir: DirV1, key: EntryKey, parts: Parts): Promise<Ref | undefined> {
  return (await FolderEntries.open(dir, reader(parts))).get(key);
}

export async function* entriesOf(dir: DirV1, parts: Parts): AsyncIterableIterator<[EntryKey, Ref]> {
  if (!isLargeFolder(dir)) {
    for (const [n, r] of dir.files) yield [`f:${n}`, r];
    for (const [n, r] of dir.dirs) yield [`d:${n}`, r];
    return;
  }
  yield* (await FolderEntries.open(dir, reader(parts))).entries();
}
export async function isEmpty(dir: DirV1, parts: Parts): Promise<boolean> {
  for await (const _ of entriesOf(dir, parts)) { void _; return false; }
  return true;
}

/** All blobs a listing consists of besides the folder blob itself, and all it lists (for cleanup). */
export async function contentsOf(dir: DirV1, parts: Parts): Promise<{ parts: string[]; files: string[] }> {
  const files: string[] = [];
  const add = (ref: Ref) => {
    let f = ("link" in ref ? undefined : ref) as FileRef | undefined;
    for (; f; f = f.prev) files.push(hex(f.hash)); // an entry can carry its earlier versions
  };
  if (!isLargeFolder(dir)) {
    for (const r of dir.files.values()) add(r);
    return { parts: [], files };
  }
  const own = [partOf(dir.header.sharding!.root!.cid)];
  const tree = await treeOf(dir, parts);
  const walk = async (node: TreeNode): Promise<void> => {
    for (const c of node.children) {
      if (c.type === "leaf") for (const [, r] of c.entries) add(r);
      else { own.push(partOf(c.cid!)); await walk(await tree.load(c, node.depth + 1)); }
    }
  };
  await walk(tree.root);
  return { parts: own, files };
}

export interface Difference {
  changes: Change[];
  /** Parts only the first version has, and parts only the second one has. */
  gone: string[];
  added: string[];
}

const linkOf = (r: DirRef) => `${r.link.type} ${hex(r.link.publicKey ?? r.link.hash ?? new Uint8Array(0))}`;
const encryptionOf = (r: FileRef): any => { const e = r.extra?.get?.("encryption"); return e instanceof Map ? Object.fromEntries(e) : e; };
/** The hash of what a file contains, encrypted or not (R6-17). Undefined if the entry does not say. */
export function plainHash(r: FileRef): string | undefined {
  const e = encryptionOf(r);
  return e ? e.plaintextHash && hex(Uint8Array.from(e.plaintextHash)) : hex(r.hash);
}
/**
 * Is it the same entry? For files the stored content decides, and the media type only if both carry
 * one; the time does not count, because saving the same content again changes only that. Of a
 * subfolder only counts that it is listed.
 */
export function sameEntry(a: Ref, b: Ref): boolean {
  if ("link" in a || "link" in b) return "link" in a && "link" in b && linkOf(a) === linkOf(b);
  return hex(a.hash) === hex(b.hash) && Number(a.size) === Number(b.size) && !(a.media_type !== undefined && b.media_type !== undefined && a.media_type !== b.media_type);
}
/** The same for this device's file and another device's: here the plain content decides. */
export function sameContent(a: Ref, b: Ref): boolean {
  if ("link" in a || "link" in b) return "link" in a && "link" in b;
  const [p, q] = [plainHash(a), plainHash(b)];
  if (p === undefined || q === undefined) return sameEntry(a, b);
  return p === q && Number(a.size) === Number(b.size) && !(a.media_type !== undefined && b.media_type !== undefined && a.media_type !== b.media_type);
}

/** What the second version has that the first has not, and the other way round, name by name. */
export async function compare(a: DirV1 | undefined, b: DirV1 | undefined, parts: Parts): Promise<Difference> {
  a ??= emptyFolder();
  b ??= emptyFolder();
  const before = new Map<EntryKey, Ref>();
  const after = new Map<EntryKey, Ref>();
  const gone: string[] = [];
  const added: string[] = [];

  if (isLargeFolder(a) && isLargeFolder(b)) {
    const [x, y] = [partOf(a.header.sharding!.root!.cid), partOf(b.header.sharding!.root!.cid)];
    if (x !== y) {
      gone.push(x);
      added.push(y);
      const [ta, tb] = [await treeOf(a, parts), await treeOf(b, parts)];
      await compareNodes(ta, ta.root, tb, tb.root, { before, after, gone, added });
    }
  } else {
    for (const [dir, into, own] of [[a, before, gone], [b, after, added]] as Array<[DirV1, Map<EntryKey, Ref>, string[]]>) {
      if (isLargeFolder(dir)) own.push(...(await contentsOf(dir, parts)).parts);
      for await (const [k, r] of entriesOf(dir, parts)) into.set(k, r);
    }
  }
  const changes: Change[] = [];
  for (const [key, r] of before) {
    const now = after.get(key);
    if (!now) changes.push({ key, before: r });
    else if (!sameEntry(r, now)) changes.push({ key, before: r, after: now });
  }
  for (const [key, r] of after) if (!before.has(key)) changes.push({ key, after: r });
  // A part can be in both, at another place of the tree.
  const inBoth = new Set(gone.filter((p) => added.includes(p)));
  return { changes, gone: gone.filter((p) => !inBoth.has(p)), added: added.filter((p) => !inBoth.has(p)) };
}

interface Sides { before: Map<EntryKey, Ref>; after: Map<EntryKey, Ref>; gone: string[]; added: string[] }
async function compareNodes(ta: Tree, a: TreeNode, tb: Tree, b: TreeNode, out: Sides): Promise<void> {
  const slots = (n: TreeNode) => { const m = new Map<number, TreeChild>(); let i = 0; for (let s = 0; s < 32; s++) if ((n.bitmap >>> s) & 1) m.set(s, n.children[i++]); return m; };
  const [x, y] = [slots(a), slots(b)];
  const collect = async (t: Tree, c: TreeChild | undefined, depth: number, into: Map<EntryKey, Ref>, own: string[]): Promise<void> => {
    if (!c) return;
    if (c.type === "leaf") { for (const [k, r] of c.entries) into.set(k, r); return; }
    own.push(partOf(c.cid!));
    const node = await t.load(c, depth);
    for (const child of node.children) await collect(t, child, depth + 1, into, own);
  };
  for (const s of new Set([...x.keys(), ...y.keys()])) {
    const [c, d] = [x.get(s), y.get(s)];
    if (c?.type === "node" && d?.type === "node") {
      if (partOf(c.cid!) === partOf(d.cid!)) continue;
      out.gone.push(partOf(c.cid!));
      out.added.push(partOf(d.cid!));
      await compareNodes(ta, await ta.load(c, a.depth + 1), tb, await tb.load(d, b.depth + 1), out);
    } else {
      await collect(ta, c, a.depth + 1, out.before, out.gone);
      await collect(tb, d, b.depth + 1, out.after, out.added);
    }
  }
}

/**
 * A version with some entries changed, written the way FS5 writes it: through `FolderEntries`, which
 * knows when a folder has to change its form. `from` is not touched. `keep` stores a new part and
 * answers its hash.
 */
export async function change(from: DirV1 | undefined, changes: Iterable<[EntryKey, Ref | undefined]>, parts: Parts, keep: (bytes: Uint8Array) => Promise<string>, encrypted: boolean): Promise<{ dir: DirV1; made: string[] }> {
  const dir: DirV1 = from ? { magic: from.magic, header: { ...from.header }, dirs: new Map(from.dirs), files: new Map(from.files) } : emptyFolder();
  const made: string[] = [];
  const entries = await FolderEntries.open(dir, {
    encrypted,
    downloadBlobAsBytes: reader(parts).downloadBlobAsBytes,
    uploadBlob: async (blob) => {
      const hash = await keep(new Uint8Array(await blob.arrayBuffer()));
      made.push(hash);
      return { hash: new Uint8Array([0x1e, ...unhex(hash)]) };
    },
  });
  for (const [key, ref] of changes) ref ? await entries.set(key, ref) : await entries.remove(key);
  await entries.store();
  return { dir, made };
}
