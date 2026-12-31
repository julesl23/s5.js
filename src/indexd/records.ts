/**
 * What the metadata of our objects says (D4.1, D7.2). FROZEN once released: golden vectors in
 * `test/indexd/records.test.ts`.
 *
 *   "S5JS" | version 0x01 | kind
 *   kind 0x01  blob:     BLAKE3 (32) | size u64le
 *   kind 0x02  registry: length u8 | entry (serialized RegistryEntry) | BLAKE3 of the entry it replaces (32, or zeros)
 *
 * Without the magic an object is FOREIGN: another program's, never read and never deleted. With it but
 * with an unknown version or kind it comes FROM A NEWER RELEASE: then this one uploads and cleans up
 * nothing at all (R2-8), because it cannot know what depends on it. So whatever later releases want
 * older ones to ignore must not begin with this magic.
 */
import type { CryptoImplementation } from "../api/crypto.js";
import { deserializeRegistryEntry, serializeRegistryEntry, type RegistryEntry } from "../registry/entry.js";
import { decodeLittleEndian, encodeLittleEndian } from "../util/little_endian.js";

const MAGIC = [0x53, 0x35, 0x4a, 0x53]; // "S5JS"
const VERSION = 0x01;
const BLOB = 0x01;
const REGISTRY = 0x02;
/** type 1 + public key 33 + revision 8 + length 1 + data at most 48 + signature 64 */
const ENTRY_MIN = 107;
export const NO_ENTRY = new Uint8Array(32);

export type ObjectRecord =
  | { kind: "blob"; hash: Uint8Array; size: number }
  | { kind: "registry"; entry: Uint8Array; prev: Uint8Array }
  | { kind: "foreign" }
  | { kind: "newer" };

export function encodeBlobRecord(hash: Uint8Array, size: number): Uint8Array {
  if (hash.length !== 32) throw new Error("a blob record needs a 32-byte hash");
  return new Uint8Array([...MAGIC, VERSION, BLOB, ...hash, ...encodeLittleEndian(size, 8)]);
}

export function encodeRegistryRecord(entry: Uint8Array, prev: Uint8Array): Uint8Array {
  if (entry.length < ENTRY_MIN || entry.length > 155 || prev.length !== 32) throw new Error("not a registry entry");
  return new Uint8Array([...MAGIC, VERSION, REGISTRY, entry.length, ...entry, ...prev]);
}

export function decodeRecord(metadata: Uint8Array): ObjectRecord {
  if (!MAGIC.every((b, i) => metadata[i] === b)) return { kind: "foreign" };
  if (metadata[4] === VERSION) {
    const body = metadata.subarray(6);
    if (metadata[5] === BLOB && body.length === 40) {
      return { kind: "blob", hash: body.slice(0, 32), size: decodeLittleEndian(body.subarray(32)) };
    }
    if (metadata[5] === REGISTRY && body.length === 1 + body[0] + 32 && body[0] >= ENTRY_MIN) {
      return { kind: "registry", entry: body.slice(1, 1 + body[0]), prev: body.slice(1 + body[0]) };
    }
  }
  // Also a known kind of another length: nobody but a newer release writes that.
  return { kind: "newer" };
}

/** A registry entry together with its bytes and their hash, which is how records name it. */
export interface SignedEntry {
  readonly entry: RegistryEntry;
  readonly bytes: Uint8Array;
  /** BLAKE3 of `bytes`, hex. */
  readonly id: string;
}

export function signedEntry(from: RegistryEntry | Uint8Array, crypto: CryptoImplementation): SignedEntry {
  // Copies: FS5 and the download path rewrite the first byte of hashes they are given.
  const bytes = from instanceof Uint8Array ? from.slice() : serializeRegistryEntry(from);
  return { entry: copyEntry(deserializeRegistryEntry(bytes)), bytes, id: hex(crypto.hashBlake3Sync(bytes)) };
}
export const copyEntry = (e: RegistryEntry): RegistryEntry => ({ pk: e.pk.slice(), revision: e.revision, data: e.data.slice(), signature: e.signature.slice() });

/**
 * Which of two entries for one key counts (D7.3): the higher revision, then the greater bytes. It
 * depends on the entries alone, so every device comes to the same answer in whatever order they arrive.
 */
export function beats(a: SignedEntry, b: SignedEntry): boolean {
  if (a.entry.revision !== b.entry.revision) return a.entry.revision > b.entry.revision;
  for (let i = 0; i < Math.min(a.bytes.length, b.bytes.length); i++) if (a.bytes[i] !== b.bytes[i]) return a.bytes[i] > b.bytes[i];
  return a.bytes.length > b.bytes.length;
}

/** The hash of the blob an entry points at, hex. */
export function blobOf(entry: RegistryEntry): string {
  const { data } = entry;
  return hex(data[0] === 0x1e || data[0] === 0x1f ? data.subarray(1, 33) : data.subarray(3, 35));
}

const DIGITS = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export const hex = (b: Uint8Array): string => { let s = ""; for (let i = 0; i < b.length; i++) s += DIGITS[b[i]]; return s; };
export function unhex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}
