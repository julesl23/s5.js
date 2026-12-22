import type { DirRef, FileRef } from "../dirv1/types.js";

/** An entry of a large folder. Key: `f:<file name>` or `d:<folder name>`. */
export type TreeEntry = [key: string, value: FileRef | DirRef];

/** What a slot of a node holds. */
export type TreeChild =
  | { type: "leaf"; entries: TreeEntry[] }
  /** A further node: its address, its decoded content, or both. Without `cid` it is not stored yet. */
  | { type: "node"; cid?: Uint8Array; node?: TreeNode; loading?: Promise<TreeNode> };

/** A node of the tree in memory. */
export interface TreeNode {
  /** Which of the 32 slots are in use (unsigned). */
  bitmap: number;
  /** One child per slot in use, in the order of the slots. */
  children: TreeChild[];
  /** Number of entries in this node and everything below it. */
  count: number;
  /** 0 for the root. */
  depth: number;
  /** Differs from what is stored. A changed node always has a changed parent. */
  changed: boolean;
}

export interface HAMTConfig {
  /** Bits of the hash used per level (5 = 32 slots). */
  bitsPerLevel: number;
  /** A leaf with more entries is split. Readers follow the stored tree and never this number. */
  maxInlineEntries: number;
  /** 0 = xxhash64, 1 = blake3 (first 64 bits). */
  hashFunction: 0 | 1;
}

/** Where a tree keeps its blobs. `S5APIInterface` fits. */
export interface TreeBlobs {
  uploadBlob(blob: Blob): Promise<{ hash: Uint8Array }>;
  downloadBlobAsBytes(hash: Uint8Array): Promise<Uint8Array>;
  /** The folder the tree belongs to, for error messages. */
  path?: string;
  /** The folder blob is encrypted. What goes through `uploadBlob` is not. */
  encrypted?: boolean;
}
