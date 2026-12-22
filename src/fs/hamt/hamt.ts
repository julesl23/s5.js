import type { DirRef, FileRef } from "../dirv1/types.js";
import { decodeS5, encodeS5 } from "../dirv1/cbor-config.js";
import { DIR_REF_KEYS, FILE_REF_KEYS } from "../dirv1/types.js";
import { DirV1Serialiser, checkFields } from "../dirv1/serialisation.js";
import { S5FolderFormatError } from "../errors.js";
import type { HAMTConfig, TreeBlobs, TreeChild, TreeEntry, TreeNode } from "./types.js";
import { HAMTBitmapOps, HAMTHasher, wellFormed } from "./utils.js";

/** Version of the stored tree. Version 1 is the old, lossy form: see `old-form.ts`. */
export const TREE_VERSION = 2;

/**
 * The tree that holds the entries of a large folder: a hash array mapped trie.
 *
 * - Keys are `f:<name>` for files and `d:<name>` for folders. The hash of the key, read five bits
 *   at a time from its low end, says which slot of each node leads to the entry. This is the ONLY
 *   rule for finding a place, at every depth.
 * - A slot holds either a leaf (entries, stored inside the node) or the address of a further node,
 *   which is a blob of its own. A leaf with more than `maxInlineEntries` entries becomes a node,
 *   unless all bits of the hash are used up: then it simply grows.
 * - Entries are ordered by those same digits, then by name. The order therefore does not depend on
 *   how the tree happens to be split, and "continue after this key" works across changes.
 *
 * **Changes happen in memory.** They mark every node up to the root. `commit()` stores the marked
 * nodes, children before parents, and enters each new address in its parent; only then can the
 * tree be serialised. (Up to beta.57 a changed node was uploaded at once and its new address was
 * ignored in two places: from about 30,000 entries on, saves and deletes were silently lost.)
 *
 * A tree that is only read is never changed, so readers may share one. Whoever wants to change a
 * tree must open a copy of their own.
 */
export class HAMT {
  /**
   * Levels below the root, as far as this instance has met them: exact after `fromEntries`, and
   * never lowered by a deletion.
   */
  deepest = 0;
  readonly config: HAMTConfig;
  private readonly bits: HAMTBitmapOps;
  private readonly hasher = new HAMTHasher();
  /** Deepest level that still has bits of the hash to go by. */
  private readonly maxDepth: number;
  private root: TreeNode;

  constructor(private readonly blobs: TreeBlobs, config?: Partial<HAMTConfig>) {
    this.config = { bitsPerLevel: 5, maxInlineEntries: 100, hashFunction: 0, ...config };
    this.bits = new HAMTBitmapOps(this.config.bitsPerLevel);
    this.maxDepth = Math.ceil(64 / this.config.bitsPerLevel) - 1;
    this.root = { bitmap: 0, children: [], count: 0, depth: 0, changed: false };
  }

  /** Number of entries in the tree. */
  get count(): number {
    return this.root.count;
  }

  /** A new tree with these entries (keys must be distinct). Nothing is stored yet. */
  static async fromEntries(
    blobs: TreeBlobs,
    entries: Iterable<TreeEntry>,
    config?: Partial<HAMTConfig>
  ): Promise<HAMT> {
    const tree = new HAMT(blobs, config);
    await tree.hasher.initialize();
    const placed = Array.from(entries, (entry) => ({ entry, order: tree.orderOf(tree.hashOf(entry[0])) }));
    placed.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.entry[0] < b.entry[0] ? -1 : 1));
    tree.root = tree.buildNode(placed.map((p) => p.entry), 0);
    return tree;
  }

  /** Add or replace an entry. Answers `true` if the key is new. */
  async insert(key: string, value: FileRef | DirRef): Promise<boolean> {
    await this.hasher.initialize();
    return this.insertAt(this.root, this.hashOf(key), key, value);
  }

  async get(key: string): Promise<FileRef | DirRef | undefined> {
    await this.hasher.initialize();
    const hash = this.hashOf(key);
    let node = this.root;
    for (;;) {
      const slot = this.bits.getIndex(hash, node.depth);
      if (!this.bits.hasBit(node.bitmap, slot)) return undefined;
      const child = node.children[this.bits.getChildIndex(node.bitmap, slot)];
      if (child.type === "leaf") return child.entries.find(([k]) => k === key)?.[1];
      node = await this.load(child, node.depth + 1);
    }
  }

  /** Remove an entry. Answers whether it was there. */
  async delete(key: string): Promise<boolean> {
    await this.hasher.initialize();
    return this.deleteAt(this.root, this.hashOf(key), key);
  }

  /**
   * All entries in the order of the tree; with `afterKey`, only those behind that key. The key
   * itself need not (or no longer) be in the tree. `ahead`: how many further nodes to load while
   * one is being read; for callers who want everything.
   */
  async *entries(afterKey?: string, ahead = 0): AsyncIterableIterator<TreeEntry> {
    await this.hasher.initialize();
    const after = afterKey === undefined ? undefined : { key: afterKey, hash: this.hashOf(afterKey) };
    yield* this.iterate(this.root, ahead, after);
  }

  /**
   * Store every changed node, children before parents. The listing blob itself is up to the caller.
   *
   * One upload after the other: the portal policy takes two failures in a row for a busy portal and
   * gives up, so uploads side by side would turn one short interruption into a failed save.
   */
  async commit(): Promise<void> {
    const levels: Array<Array<TreeChild & { type: "node" }>> = [];
    const collect = (node: TreeNode) => {
      for (const child of node.children) {
        if (child.type !== "node" || !child.node?.changed) continue;
        (levels[child.node.depth] ??= []).push(child);
        collect(child.node);
      }
    };
    collect(this.root);

    for (const level of levels.reverse()) {
      for (const child of level ?? []) {
        const encoded = this.encodeNode(child.node!);
        const bytes = encodeS5(encoded);
        this.checkReadable(decodeS5(bytes), child.node!);
        const { hash } = await this.blobs.uploadBlob(new Blob([bytes as BlobPart]));
        child.cid = blobAddress(hash);
        child.node!.changed = false;
      }
    }
  }

  /** The bytes of the listing blob. Throws if a node has changes that `commit()` has not stored. */
  serialise(): Uint8Array {
    const bytes = encodeS5(
      new Map<string, any>([
        ["version", TREE_VERSION],
        [
          "config",
          new Map<string, any>([
            ["bitsPerLevel", this.config.bitsPerLevel],
            ["hashFunction", this.config.hashFunction],
            ["maxInlineEntries", this.config.maxInlineEntries],
          ]),
        ],
        ["root", this.encodeNode(this.root)],
      ])
    );
    this.checkReadable(decodeS5(bytes).get("root"), this.root);
    return bytes;
  }

  /** Open a stored tree (form version 2). Nodes below the listing are loaded when needed. */
  static async deserialise(data: Uint8Array, blobs: TreeBlobs): Promise<HAMT> {
    const decoded = decodeS5(data);
    const version = decoded instanceof Map ? decoded.get("version") : undefined;
    if (version !== TREE_VERSION) {
      throw new S5FolderFormatError(`the list of its entries has version ${String(version)}`, blobs.path);
    }
    checkFields(decoded, ["version", "config", "root"], [], "the list of its entries", blobs.path);
    const config = decoded.get("config");
    checkFields(config, ["bitsPerLevel", "hashFunction", "maxInlineEntries"], [], "the list of its entries", blobs.path);
    const bitsPerLevel = config.get("bitsPerLevel");
    const hashFunction = config.get("hashFunction");
    if (![1, 2, 3, 4, 5].includes(bitsPerLevel) || (hashFunction !== 0 && hashFunction !== 1)) {
      throw new S5FolderFormatError("the list of its entries uses settings this version does not know", blobs.path);
    }
    const tree = new HAMT(blobs, { bitsPerLevel, hashFunction, maxInlineEntries: config.get("maxInlineEntries") });
    await tree.hasher.initialize();
    tree.root = tree.decodeNode(decoded.get("root"), 0);
    return tree;
  }

  /** Number of levels below the root (reads the whole tree). */
  async getDepth(): Promise<number> {
    const deepest = async (node: TreeNode): Promise<number> => {
      let depth = node.depth;
      for (const child of node.children) {
        if (child.type === "node") depth = Math.max(depth, await deepest(await this.load(child, node.depth + 1)));
      }
      return depth;
    };
    return deepest(this.root);
  }

  // --- changing -------------------------------------------------------------------------------

  private async insertAt(node: TreeNode, hash: bigint, key: string, value: FileRef | DirRef): Promise<boolean> {
    const slot = this.bits.getIndex(hash, node.depth);
    const at = this.bits.getChildIndex(node.bitmap, slot);

    if (!this.bits.hasBit(node.bitmap, slot)) {
      node.children.splice(at, 0, { type: "leaf", entries: [[key, value]] });
      node.bitmap = this.bits.setBit(node.bitmap, slot);
      node.count++;
      node.changed = true;
      return true;
    }

    const child = node.children[at];
    if (child.type === "node") {
      const added = await this.insertAt(await this.load(child, node.depth + 1), hash, key, value);
      if (added) node.count++;
      node.changed = true; // also for a replacement: the address of the child changes
      return added;
    }

    node.changed = true;
    const existing = child.entries.findIndex(([k]) => k === key);
    if (existing >= 0) {
      child.entries[existing] = [key, value];
      return false;
    }
    child.entries.splice(this.firstBehind(child.entries, hash, key), 0, [key, value]);
    node.count++;
    if (child.entries.length > this.config.maxInlineEntries && node.depth < this.maxDepth) {
      node.children[at] = { type: "node", node: this.buildNode(child.entries, node.depth + 1) };
    }
    return true;
  }

  private async deleteAt(node: TreeNode, hash: bigint, key: string): Promise<boolean> {
    const slot = this.bits.getIndex(hash, node.depth);
    if (!this.bits.hasBit(node.bitmap, slot)) return false;
    const at = this.bits.getChildIndex(node.bitmap, slot);
    const child = node.children[at];

    let empty: boolean;
    if (child.type === "leaf") {
      const existing = child.entries.findIndex(([k]) => k === key);
      if (existing < 0) return false;
      child.entries.splice(existing, 1);
      empty = child.entries.length === 0;
    } else {
      const below = await this.load(child, node.depth + 1);
      if (!(await this.deleteAt(below, hash, key))) return false;
      empty = below.count === 0;
    }

    node.count--;
    node.changed = true;
    if (empty) {
      node.children.splice(at, 1);
      node.bitmap = this.bits.unsetBit(node.bitmap, slot);
    }
    return true;
  }

  /** A node (with all levels below it) for entries that are already in the order of the tree. */
  private buildNode(entries: TreeEntry[], depth: number): TreeNode {
    this.deepest = Math.max(this.deepest, depth);
    const node: TreeNode = { bitmap: 0, children: [], count: entries.length, depth, changed: true };
    for (let start = 0; start < entries.length; ) {
      const slot = this.bits.getIndex(this.hashOf(entries[start][0]), depth);
      let end = start + 1;
      while (end < entries.length && this.bits.getIndex(this.hashOf(entries[end][0]), depth) === slot) end++;
      const own = entries.slice(start, end);
      node.children.push(
        own.length > this.config.maxInlineEntries && depth < this.maxDepth
          ? { type: "node", node: this.buildNode(own, depth + 1) }
          : { type: "leaf", entries: own }
      );
      node.bitmap = this.bits.setBit(node.bitmap, slot);
      start = end;
    }
    return node;
  }

  // --- order ----------------------------------------------------------------------------------

  private hashOf(key: string): bigint {
    return this.hasher.hash(key, this.config.hashFunction);
  }

  /** The hash with its digits reversed, so that comparing two of them compares digit by digit. */
  private orderOf(hash: bigint): bigint {
    let order = 0n;
    const width = BigInt(this.config.bitsPerLevel);
    for (let depth = 0; depth <= this.maxDepth; depth++) {
      order = (order << width) | BigInt(this.bits.getIndex(hash, depth));
    }
    return order;
  }

  /** Index of the first entry of an ordered leaf that comes behind `key`. */
  private firstBehind(entries: TreeEntry[], hash: bigint, key: string): number {
    const order = this.orderOf(hash);
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const other = this.orderOf(this.hashOf(entries[middle][0]));
      if (other < order || (other === order && entries[middle][0] <= key)) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private async *iterate(
    node: TreeNode,
    ahead: number,
    after?: { key: string; hash: bigint }
  ): AsyncIterableIterator<TreeEntry> {
    const from = after ? this.bits.getIndex(after.hash, node.depth) : 0;
    let at = 0;
    for (let slot = 0; slot < 1 << this.config.bitsPerLevel; slot++) {
      if (!this.bits.hasBit(node.bitmap, slot)) continue;
      const child = node.children[at++];
      if (slot < from) continue;
      const rest = slot === from ? after : undefined;
      if (child.type === "node") {
        const further = node.children.slice(at).filter((c) => c.type === "node").slice(0, ahead);
        // A failure shows when that node's turn comes.
        for (const c of further) if (c.type === "node") this.load(c, node.depth + 1).catch(() => {});
        yield* this.iterate(await this.load(child, node.depth + 1), ahead, rest);
      } else {
        const start = rest ? this.firstBehind(child.entries, rest.hash, rest.key) : 0;
        for (let i = start; i < child.entries.length; i++) yield child.entries[i];
      }
    }
  }

  // --- stored form ----------------------------------------------------------------------------

  /** The content of a child node; readers who ask at the same moment share one download. */
  private async load(child: TreeChild & { type: "node" }, depth: number): Promise<TreeNode> {
    if (child.node) return child.node;
    child.loading ??= (async () => {
      try {
        // A copy of the address: the download path rewrites the first byte of what it is given.
        const bytes = await this.blobs.downloadBlobAsBytes(child.cid!.slice());
        child.node = this.decodeNode(decodeS5(bytes), depth);
        this.deepest = Math.max(this.deepest, depth);
        return child.node;
      } finally {
        child.loading = undefined;
      }
    })();
    return child.loading;
  }

  /**
   * Reads what is about to be stored in the way every later reader will. Those readers refuse a
   * node in which an entry is not where its name leads, and with it the whole folder. So such a
   * node must never be stored: better one save that fails than a folder that cannot be read.
   */
  private checkReadable(decoded: any, node: TreeNode): void {
    try {
      const again = this.decodeNode(decoded, node.depth);
      again.children.forEach((child, at) => {
        const now = node.children[at];
        if (child.type !== "leaf" || now.type !== "leaf") return;
        const same = (key: string, i: number) => key === child.entries[i]?.[0] && key === wellFormed(key);
        if (!now.entries.every(([key], i) => same(key, i))) throw new Error("a name changes when it is stored");
      });
    } catch (e) {
      throw new Error(
        `Large folder: the list of entries could not be read again after storing it, so it was not stored (${(e as Error).message})`
      );
    }
  }

  private encodeNode(node: TreeNode): Map<string, any> {
    const children = node.children.map((child) => {
      if (child.type === "node") {
        if (!child.cid || child.node?.changed) {
          throw new Error("Large folder: the tree has changes that are not stored yet (call commit() first)");
        }
        return new Map<string, any>([["type", "node"], ["cid", child.cid]]);
      }
      return new Map<string, any>([
        ["type", "leaf"],
        ["entries", child.entries.map(([key, value]) => [key, encodeEntry(key, value)])],
      ]);
    });
    return new Map<string, any>([
      ["bitmap", node.bitmap],
      ["children", children],
      ["count", node.count],
      ["depth", node.depth],
    ]);
  }

  /** Refuses whatever this release would not write back as it was: see `checkFields`. */
  private decodeNode(data: any, depth: number): TreeNode {
    const { path } = this.blobs;
    const part = "a part of the list of its entries";
    checkFields(data, ["bitmap", "children", "count", "depth"], [], part, path);
    const children = data.get("children");
    const bitmap = data.get("bitmap");
    if (
      !Array.isArray(children) ||
      typeof bitmap !== "number" ||
      typeof data.get("count") !== "number" ||
      this.bits.countBits(bitmap) !== children.length ||
      data.get("depth") !== depth ||
      depth > this.maxDepth
    ) {
      throw new S5FolderFormatError(`${part} has an unexpected structure`, path);
    }
    const slots: number[] = [];
    for (let slot = 0; slot < 1 << this.config.bitsPerLevel; slot++) if (this.bits.hasBit(bitmap, slot)) slots.push(slot);
    return {
      bitmap: bitmap >>> 0,
      count: data.get("count"),
      depth,
      changed: false,
      children: children.map((child: Map<string, any>, at): TreeChild => {
        if (child instanceof Map && child.get("type") === "node") {
          checkFields(child, ["type", "cid"], [], part, path);
          return { type: "node", cid: child.get("cid") };
        }
        checkFields(child, ["type", "entries"], [], part, path);
        if (child.get("type") !== "leaf" || !Array.isArray(child.get("entries"))) {
          throw new S5FolderFormatError(`${part} has an unexpected structure`, path);
        }
        const entries = child.get("entries").map((entry: [string, any]): TreeEntry => {
          const [key, value] = entry;
          if (entry.length !== 2 || !/^[fd]:/.test(key)) throw new S5FolderFormatError("an entry has an unexpected structure", path);
          // An entry in the wrong place would be listed but answered with "not there" by name.
          if (this.bits.getIndex(this.hashOf(key), depth) !== slots[at]) {
            throw new S5FolderFormatError("an entry is not where its name leads", path);
          }
          return [key, decodeEntry(key, value, path)];
        });
        return { type: "leaf", entries };
      }),
    };
  }
}

/**
 * The address of a stored blob as large folders keep it: 33 bytes, first byte always `1e`. Uploads
 * and downloads leave `1e` or `1f` there, depending on the path taken; the digest is what counts.
 */
export function blobAddress(hash: Uint8Array): Uint8Array {
  const address = new Uint8Array(33);
  address[0] = 0x1e;
  address.set(hash.subarray(hash.length - 32), 1);
  return address;
}

/**
 * One entry, written by the SAME functions as in a small folder. A second encoder is how large
 * folders came to lose the keys of encrypted files: it had fallen behind.
 */
function encodeEntry(key: string, value: FileRef | DirRef): Map<number, any> {
  return key.startsWith("f:")
    ? DirV1Serialiser.serialiseFileRef(value as FileRef)
    : DirV1Serialiser.serialiseDirRef(value as DirRef);
}

const FILE_FIELDS = Object.values(FILE_REF_KEYS);
const FOLDER_FIELDS = Object.values(DIR_REF_KEYS);

function decodeEntry(key: string, value: any, path?: string): FileRef | DirRef {
  const what = "an entry";
  try {
    if (!key.startsWith("f:")) {
      checkFields(value, [DIR_REF_KEYS.LINK], FOLDER_FIELDS, what, path);
      return DirV1Serialiser.deserialiseDirRef(value);
    }
    // An entry can carry its earlier versions, each inside the one after it.
    for (let version = value; version !== undefined; version = version.get(FILE_REF_KEYS.PREV)) {
      checkFields(version, [FILE_REF_KEYS.HASH, FILE_REF_KEYS.SIZE], FILE_FIELDS, what, path);
      const places = version.get(FILE_REF_KEYS.LOCATIONS) ?? [];
      if (!Array.isArray(places) || !places.every((p) => Array.isArray(p) && p.length === 2)) {
        throw new S5FolderFormatError(`${what} has an unexpected structure`, path);
      }
    }
    return DirV1Serialiser.deserialiseFileRef(value);
  } catch (e) {
    if (e instanceof S5FolderFormatError) throw e;
    // A kind of link or location this release does not know.
    throw new S5FolderFormatError(`${what} has an unexpected structure (${(e as Error).message})`, path);
  }
}
