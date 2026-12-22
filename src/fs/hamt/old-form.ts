import type { DirRef, DirV1, FileRef } from "../dirv1/types.js";
import { decodeS5 } from "../dirv1/cbor-config.js";
import { savedBeforeBeta56 } from "../dirv1/serialisation.js";
import { S5FolderFormatError } from "../errors.js";
import type { TreeBlobs, TreeEntry } from "./types.js";
import { HAMTBitmapOps, HAMTHasher, inGroups, withWellFormedNames } from "./utils.js";

/**
 * Large folders as beta.57 and earlier stored them. READ ONLY: nothing is ever written in this
 * form again.
 *
 * What those releases did to the entries, and what follows for reading them:
 * - They kept only hash and size of a file (the key of an encrypted file, its time and media type
 *   are gone) and only the type of a link to a subfolder.
 * - Some entries are not where their name leads, so a search by name misses them. The tree is
 *   therefore read as a WHOLE, for every read and for the conversion alike.
 * - beta.55 and earlier read such a folder as empty and saved their files next to the tree, in
 *   the part of the folder blob that should be empty ("hidden" entries). Those are complete.
 */
export interface OldFolder {
  /** Every entry, each name once. Incomplete if `problem` is set. */
  entries: TreeEntry[];
  /** Why a part of the tree could not be loaded. */
  problem?: unknown;
  /**
   * The tree has a second level. Those releases lost every change they made there and reported it
   * as saved. How many cannot be told: replaced and deleted files leave no trace in the counters.
   */
  savesMayBeLost: boolean;
  /**
   * For a folder with a `problem`: the entry that certainly has this name. Throws the problem when
   * the entry might be in the missing part, and never answers "not there".
   */
  find(key: string): FileRef | DirRef;
}

const DOWNLOADS_AT_ONCE = 4;

interface OldNode {
  bitmap: number;
  children: Array<{ entries: TreeEntry[] } | { cid: Uint8Array; node?: OldNode }>;
}

export async function readOldFolder(dir: DirV1, blobs: TreeBlobs): Promise<OldFolder> {
  const header = dir.header.sharding!.root!;
  const listing = decodeS5(await blobs.downloadBlobAsBytes(header.cid.slice()));
  const config = listing instanceof Map ? listing.get("config") : undefined;
  if (!(config instanceof Map) || listing.get("version") !== 1) {
    throw new S5FolderFormatError("the list of its entries and its first element do not belong together", blobs.path);
  }
  const bits = new HAMTBitmapOps(config.get("bitsPerLevel"));
  const hasher = new HAMTHasher();
  await hasher.initialize();

  // 1. All nodes. One that cannot be loaded does not stop the others.
  let problem: unknown;
  const root = decodeNode(listing.get("root"), blobs.path);
  const loadBelow = async (node: OldNode): Promise<void> => {
    await inGroups(node.children.filter((c) => "cid" in c), DOWNLOADS_AT_ONCE, async (child) => {
      if (!("cid" in child)) return;
      try {
        child.node = decodeNode(decodeS5(await blobs.downloadBlobAsBytes(child.cid.slice())), blobs.path);
      } catch (e) {
        problem ??= e;
        return;
      }
      await loadBelow(child.node);
    });
  };
  await loadBelow(root);

  /** Where beta.57 itself looks for a name. `null`: the way leads into a part that is missing. */
  const lookUp = (key: string): FileRef | DirRef | undefined | null => {
    const hash = hasher.hash(key, config.get("hashFunction"));
    let node = root;
    for (let depth = 0; ; depth++) {
      const single = node.children.length === 1 && node.bitmap === 1 && "entries" in node.children[0];
      const slot = single ? 0 : bits.getIndex(hash, depth);
      if (!bits.hasBit(node.bitmap, slot)) return undefined;
      const child = node.children[bits.getChildIndex(node.bitmap, slot)];
      if ("entries" in child) return child.entries.find(([k]) => k === key)?.[1];
      if (!child.node) return null;
      node = child.node;
    }
  };

  // 2. Everything that is there, by name.
  const versions = new Map<string, Array<FileRef | DirRef>>();
  const add = (key: string, value: FileRef | DirRef) => {
    const known = versions.get(key);
    if (known) known.push(value);
    else versions.set(key, [value]);
  };
  const collect = (node: OldNode): void => {
    for (const child of node.children) {
      if ("entries" in child) for (const [key, value] of child.entries) add(key, value);
      else if (child.node) collect(child.node);
    }
  };
  collect(root);
  // Hidden names were stored as the app gave them, so two of them may become the same one here.
  const hidden = new Map<string, Array<FileRef | DirRef>>();
  const addHidden = (key: string, value: FileRef | DirRef) => {
    hidden.set(key, [...(hidden.get(key) ?? []), value]);
    add(key, value);
  };
  for (const [name, ref] of withWellFormedNames(dir.files)) addHidden(`f:${name}`, ref);
  for (const [name, ref] of withWellFormedNames(dir.dirs)) addHidden(`d:${name}`, ref);
  /** The tree keeps less about an entry than the folder blob does: same content, take the latter. */
  const complete = (key: string, value: FileRef | DirRef) => hidden.get(key)?.find((h) => sameContent(value, h)) ?? value;

  // What is hidden is certainly the newer version only if beta.55 or earlier saved last and both
  // counters still say 1,000, their value at the split. The counters alone do not prove it: beta.56
  // and beta.57 also leave 1,000 behind when they add and delete equally often.
  const hiddenIsNewer =
    savedBeforeBeta56.has(dir) && header.totalEntries === 1000 && listing.get("root").get("count") === 1000;

  // 3. One name, several versions. The same content once, in its most complete form; different
  //    content is kept, under a name of its own.
  const entries = new Map<string, FileRef | DirRef>();
  const others: TreeEntry[] = [];
  for (const [key, all] of versions) {
    const shown = lookUp(key);
    const hiddenOne = hidden.get(key)?.[0];
    const first = complete(key, (hiddenIsNewer ? hiddenOne : undefined) ?? shown ?? hiddenOne ?? all[0]);
    entries.set(key, first);
    for (const value of all) others.push([key, value]);
  }
  for (const [key, value] of others) keepAsRecovered(entries, key, value);

  return {
    entries: [...entries],
    problem,
    savesMayBeLost: root.children.some((c) => "cid" in c),
    find(key) {
      const shown = lookUp(key);
      const hiddenOne = hidden.get(key)?.[0];
      const found = (hiddenIsNewer ? hiddenOne : undefined) ?? shown;
      // On the way there a part is missing: another version may be in it, so do not guess.
      if (!found && (shown === null || !hiddenOne)) throw problem;
      return complete(key, found ?? hiddenOne!);
    },
  };
}

/**
 * Keep a second version of `key` under a name of its own, unless `key` itself has this content. Is
 * the same content there already under that name, the entry that says more about it stays: only that
 * one may have the key of an encrypted file.
 */
export function keepAsRecovered(entries: Map<string, FileRef | DirRef>, key: string, value: FileRef | DirRef): void {
  if (sameContent(entries.get(key)!, value)) return;
  for (let digits = 8; digits <= 64; digits *= 2) {
    const name = recoveredName(key, value, digits);
    const taken = entries.get(name);
    if (taken && !sameContent(taken, value)) continue;
    if (!taken || details(value) > details(taken)) entries.set(name, value);
    return;
  }
}

function decodeNode(data: any, path?: string): OldNode {
  const children = data instanceof Map ? data.get("children") : undefined;
  if (!Array.isArray(children)) throw new S5FolderFormatError("a part of the list of its entries has an unexpected structure", path);
  return {
    bitmap: data.get("bitmap"),
    children: children.map((child: Map<string, any>) =>
      child.get("type") === "node"
        ? { cid: child.get("cid") }
        : { entries: withWellFormedNames<any>(child.get("entries")).map(([key, value]): TreeEntry => [key, decodeEntry(key, value)]) }
    ),
  };
}

/** What was lost stays `undefined`; it is never replaced by a guess here. */
function decodeEntry(key: string, value: Map<string, any>): FileRef | DirRef {
  if (key.startsWith("f:")) return { hash: value.get("hash"), size: value.get("size") };
  const link = value.get("link");
  const hash = link.get("hash");
  return { link: { type: link.get("type"), ...(hash ? { hash } : {}) } };
}

/** The bytes that say which content an entry stands for; `undefined` for a link that lost them. */
const contentOf = (value: FileRef | DirRef): Uint8Array | undefined =>
  "link" in value ? (value.link.publicKey ?? value.link.hash) : value.hash;

const details = (value: FileRef | DirRef): number => Object.values(value).filter((v) => v !== undefined).length;

function sameContent(a: FileRef | DirRef, b: FileRef | DirRef): boolean {
  const [x, y] = [contentOf(a), contentOf(b)];
  // The address of a subfolder follows from its name, so one that was lost cannot contradict.
  if (!x || !y) return true;
  return x.length === y.length && x.every((byte, i) => byte === y[i]);
}

/** `f:a.txt` → `f:a (recovered 3f9c21ab).txt`; the digits are those of the content's hash. */
function recoveredName(key: string, value: FileRef | DirRef, digits: number): string {
  const hash = Array.from(contentOf(value)!, (b) => b.toString(16).padStart(2, "0")).join("").slice(-64, -64 + digits || undefined);
  const dot = key.lastIndexOf(".");
  const end = dot > 2 && key.startsWith("f:") ? dot : key.length;
  return `${key.slice(0, end)} (recovered ${hash})${key.slice(end)}`;
}
