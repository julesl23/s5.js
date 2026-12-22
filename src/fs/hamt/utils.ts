import { blake3 } from "@noble/hashes/blake3";
import xxhashInit from "xxhash-wasm";
import { xxh64 } from "./xxh64.js";

/**
 * Bitmap operations for HAMT nodes
 */
export class HAMTBitmapOps {
  constructor(private bitsPerLevel: number) {}

  /**
   * Extract index at given depth from hash
   * @param hash 64-bit hash value
   * @param depth Current depth in tree
   * @returns Index (0-31 for 5 bits per level)
   */
  getIndex(hash: bigint, depth: number): number {
    const shift = BigInt(depth * this.bitsPerLevel);
    const mask = BigInt((1 << this.bitsPerLevel) - 1);
    return Number((hash >> shift) & mask);
  }

  /**
   * Check if bit is set at index
   */
  hasBit(bitmap: number, index: number): boolean {
    return (bitmap & (1 << index)) !== 0;
  }

  /**
   * Set bit at index. Always unsigned: JavaScript's bit operators would make the bitmap
   * negative once slot 31 is in use.
   */
  setBit(bitmap: number, index: number): number {
    return (bitmap | (1 << index)) >>> 0;
  }

  /**
   * Unset bit at index (unsigned, as `setBit`)
   */
  unsetBit(bitmap: number, index: number): number {
    return (bitmap & ~(1 << index)) >>> 0;
  }

  /**
   * Count bits set before index (popcount)
   * Used to find child position in sparse array
   */
  popcount(bitmap: number, index: number): number {
    const mask = (1 << index) - 1;
    return this.countBits(bitmap & mask);
  }

  /**
   * Count total bits set in number
   * Efficient bit counting using parallel bit manipulation
   */
  countBits(n: number): number {
    // Fix for JavaScript's signed 32-bit integers
    n = n >>> 0; // Convert to unsigned 32-bit
    n = n - ((n >>> 1) & 0x55555555);
    n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
    return (((n + (n >>> 4)) & 0xf0f0f0f) * 0x1010101) >>> 24;
  }

  /**
   * Get child index in sparse array for given bitmap position
   */
  getChildIndex(bitmap: number, index: number): number {
    return this.popcount(bitmap, index);
  }
}

/** xxhash64, set once by `initialize()` for all hashers. */
let h64: ((input: string) => bigint) | undefined;
let loading: Promise<void> | undefined;

/**
 * Hash functions for HAMT
 */
export class HAMTHasher {
  /**
   * Load xxhash (WebAssembly). Where that cannot start, the SAME hash in plain JavaScript takes
   * over. It must be the same one: the hash decides where an entry is kept, and up to beta.57 a
   * browser that blocks WebAssembly could not find what other browsers had saved.
   */
  async initialize(): Promise<void> {
    loading ??= xxhashInit().then(
      (wasm) => {
        h64 = (input) => wasm.h64(input);
      },
      () => {
        h64 = xxh64;
      }
    );
    await loading;
  }

  /** 64-bit hash of a key; 0 = xxhash64, 1 = blake3 (first 64 bits). Call `initialize()` first. */
  hash(key: string, hashFunction: number): bigint {
    if (hashFunction === 0) {
      if (!h64) throw new Error("HAMTHasher: initialize() first");
      return h64(key);
    }
    const hash = blake3(new TextEncoder().encode(key));
    return new DataView(hash.buffer, hash.byteOffset, hash.byteLength).getBigUint64(0, false);
  }

  /** `hash`, loading the hash function first if necessary. */
  async hashKey(key: string, hashFunction: number): Promise<bigint> {
    await this.initialize();
    return this.hash(key, hashFunction);
  }
}

/**
 * A name as it can be stored. Half an emoji (a lone surrogate, as left by cutting a string in the
 * middle) has no UTF-8 form. Encoders and decoders replace it, each in its own way, and the stored
 * name would then no longer lead to the place its hash pointed to. So it is replaced here, before
 * the name is used, in the way `TextEncoder` and with it the hash does it.
 */
export function wellFormed(name: string): string {
  return name.replace(/[\ud800-\udfff]/gu, "\ufffd");
}

/**
 * Entries under their `wellFormed` names. Two names may become the same one by that. The one that
 * already was in this form comes first, so that it can keep its name.
 */
export function withWellFormedNames<T>(entries: Iterable<[string, T]>): Array<[string, T]> {
  const [same, changed]: [Array<[string, T]>, Array<[string, T]>] = [[], []];
  for (const [name, value] of entries) {
    const now = wellFormed(name);
    (now === name ? same : changed).push([now, value]);
  }
  return [...same, ...changed];
}

/**
 * Run `work` for every item, `atOnce` at a time. If one fails, the others of its group are waited
 * for before the error is passed on: nothing may still be running when the caller gives up.
 */
export async function inGroups<T>(items: T[], atOnce: number, work: (item: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += atOnce) {
    const results = await Promise.allSettled(items.slice(i, i + atOnce).map(work));
    for (const r of results) if (r.status === "rejected") throw r.reason;
  }
}
