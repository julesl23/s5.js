/**
 * The stored form of encrypted files (beta.59).
 *
 * FROZEN: other programs (the transcoder, bridges, players) read what is written here.
 *
 * - A file is encrypted in chunks of 262,144 bytes (262,160 stored) with XChaCha20-Poly1305. The
 *   nonce is the number of the chunk, 24 bytes, little-endian. Zero bytes at the end hide the exact
 *   size; they never make the last chunk larger than 262,144 bytes.
 * - A file whose encrypted form fits into one upload is stored as one blob, as ever.
 * - A larger one is cut after every 127 chunks. The number of the chunk RUNS ON through all pieces, so
 *   the pieces, joined, are the same bytes as one large file. What the CID names is then a small list,
 *   itself an encrypted file: a line with the mark and version, then JSON.
 *
 * The nonces of every file start at 0, so a key belongs to one file: the list has its own.
 */
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";
import { base64url } from "multiformats/bases/base64";
import type { CryptoImplementation } from "../api/crypto.js";
import { padFileSize } from "../encryption/padding.js";
import Multibase from "../identifier/multibase.js";
import { decodeLittleEndian, encodeLittleEndian } from "../util/little_endian.js";
import { S5EncryptedFileError } from "./errors.js";

export const CHUNK_SIZE = 262144;
const TAG_SIZE = 16;
const STORED_CHUNK_SIZE = CHUNK_SIZE + TAG_SIZE;
/** 127 chunks are 33,294,320 bytes, the most that stays below the limit of an upload. */
export const CHUNKS_PER_PIECE = 127;
/** The largest file the portals take in one upload (S5 0.14.1, fixed in its code). */
export const MAX_UPLOAD_SIZE = 33554432;

const LIST_MARK = "S5.pro/pieces";
const LIST_VERSION = "1";

const CID_TYPE_ENCRYPTED = 0xae;
const CID_TYPE_RAW = 0x26;
const ALGORITHM_XCHACHA20POLY1305 = 0xa6;
/** What docs/API.md wrongly told callers to put there until beta.58; such CIDs exist. */
const ALGORITHM_IN_OLD_DOCS = 0x01;
const CHUNK_SIZE_POWER = 18;
const MULTIHASH = 0x1f;
const MULTIHASH_NEW = 0x1e;

const HEX_32_BYTES = /^[0-9a-f]{64}$/i;

export interface EncryptedLayout {
  /** Size of the content in bytes. */
  size: number;
  chunks: number;
  /** Zero bytes after the content, inside the last chunk. */
  padding: number;
  /** Size of the whole encrypted file. */
  encryptedSize: number;
}

export function layoutOf(size: number): EncryptedLayout {
  const chunks = Math.max(1, Math.ceil(size / CHUNK_SIZE));
  const tags = chunks * TAG_SIZE;
  const roomInLastChunk = chunks * CHUNK_SIZE - size;
  const padding = Math.min(padFileSize(size + tags) - size - tags, roomInLastChunk);
  return { size, chunks, padding, encryptedSize: size + padding + tags };
}

/**
 * Let the page (or other requests) go on for a moment. Not `setTimeout`: browsers hold timers back in
 * a tab that is in the background, up to a minute each, and an upload there would nearly stop.
 */
function pause(): Promise<void> {
  const immediate = (globalThis as any).setImmediate;
  if (typeof immediate === "function") return new Promise((resolve) => immediate(resolve));
  if (typeof MessageChannel === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });
}

/** About 2 MB of encryption and hashing between two pauses. */
const CHUNKS_BETWEEN_PAUSES = 8;

/** Encrypt the chunks `from` (included) to `to` (excluded) of `file`, and hash the result. */
export async function encryptChunks(
  crypto: CryptoImplementation,
  file: Blob,
  key: Uint8Array,
  layout: EncryptedLayout,
  from: number,
  to: number
): Promise<{ blob: Blob; hash: Uint8Array }> {
  const hasher = blake3.create({});
  const parts: Uint8Array[] = [];
  for (let i = from; i < to; i++) {
    const at = i * CHUNK_SIZE;
    const end = Math.min(at + CHUNK_SIZE, layout.size);
    let plain = new Uint8Array(await file.slice(at, end).arrayBuffer());
    if (plain.length !== end - at) {
      throw new S5EncryptedFileError("The file has become shorter while it was being read", "file-changed");
    }
    if (i === layout.chunks - 1 && layout.padding > 0) {
      const padded = new Uint8Array(plain.length + layout.padding);
      padded.set(plain);
      plain = padded;
    }
    const encrypted = await crypto.encryptXChaCha20Poly1305(key, encodeLittleEndian(i, 24), plain);
    hasher.update(encrypted);
    parts.push(encrypted);
    if ((i - from) % CHUNKS_BETWEEN_PAUSES === CHUNKS_BETWEEN_PAUSES - 1) await pause();
  }
  return { blob: new Blob(parts as BlobPart[]), hash: hasher.digest() };
}

/** BLAKE3 of a blob, read bit by bit, with pauses. */
export async function hashOf(blob: Blob): Promise<Uint8Array> {
  const hasher = blake3.create({});
  for (let at = 0, n = 1; at < blob.size; at += CHUNK_SIZE, n++) {
    hasher.update(new Uint8Array(await blob.slice(at, at + CHUNK_SIZE).arrayBuffer()));
    if (n % CHUNKS_BETWEEN_PAUSES === 0) await pause();
  }
  return hasher.digest();
}

/**
 * Decrypt the chunks of one stored file or piece, one after another. `firstChunk` is the number of
 * its first chunk in the whole file.
 *
 * Up to beta.58 a file of an exact multiple of 262,144 bytes got a last chunk with the padding on
 * top. `lastMayBeLarger` reads those too: if the usual length does not decrypt, all that is left is tried.
 */
export async function* decryptedChunks(
  crypto: CryptoImplementation,
  bytes: Uint8Array,
  key: Uint8Array,
  firstChunk: number,
  lastMayBeLarger: boolean
): AsyncGenerator<Uint8Array> {
  for (let at = 0, i = firstChunk; at < bytes.length; at += STORED_CHUNK_SIZE, i++) {
    const nonce = encodeLittleEndian(i, 24);
    const left = bytes.length - at;
    let plain: Uint8Array;
    try {
      plain = await crypto.decryptXChaCha20Poly1305(key, nonce, bytes.subarray(at, at + STORED_CHUNK_SIZE));
    } catch {
      if (!lastMayBeLarger || left <= STORED_CHUNK_SIZE || left > STORED_CHUNK_SIZE + CHUNK_SIZE) throw damaged();
      try {
        plain = await crypto.decryptXChaCha20Poly1305(key, nonce, bytes.subarray(at));
      } catch {
        throw damaged();
      }
      yield plain;
      return;
    }
    yield plain;
    if ((i - firstChunk) % CHUNKS_BETWEEN_PAUSES === CHUNKS_BETWEEN_PAUSES - 1) await pause();
  }
}

/** Decrypt a file that is stored as one blob, and take the padding off. */
export async function decryptFile(
  crypto: CryptoImplementation,
  bytes: Uint8Array,
  key: Uint8Array,
  padding: number
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of decryptedChunks(crypto, bytes, key, 0, true)) {
    chunks.push(chunk);
    total += chunk.length;
  }
  if (padding > total) throw damaged("its padding is larger than the file");
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out.subarray(0, total - padding);
}

function damaged(why = "it cannot be decrypted with this key"): S5EncryptedFileError {
  return new S5EncryptedFileError(`The encrypted file cannot be read: ${why}`, "damaged");
}

// --- The list of pieces ------------------------------------------------------------------------

export interface StoredPiece {
  /** BLAKE3 of the encrypted piece, 32 bytes. */
  hash: Uint8Array;
  /** Its size in bytes. */
  size: number;
}

export interface PieceList {
  size: number;
  encryptedSize: number;
  padding: number;
  key: Uint8Array;
  pieces: StoredPiece[];
  /** Length of a film in seconds, as the app states it. For programs that read the list; not needed for reading the file. */
  duration?: number;
}

export function encodePieceList(list: PieceList): Uint8Array {
  const json = JSON.stringify({
    size: list.size,
    encryptedSize: list.encryptedSize,
    padding: list.padding,
    key: bytesToHex(list.key),
    ...(list.duration !== undefined && { duration: list.duration }),
    pieces: list.pieces.map((p) => ({ hash: bytesToHex(p.hash), size: p.size })),
  });
  return utf8ToBytes(`${LIST_MARK}${LIST_VERSION}\n${json}`);
}

/** Whether a reader would take a file with this beginning for a list of pieces. */
export function beginsLikeList(bytes: Uint8Array): boolean {
  const mark = utf8ToBytes(LIST_MARK);
  return bytes.length >= mark.length && mark.every((b, i) => bytes[i] === b);
}

/** The list in a decrypted file, or `undefined` if the file is an ordinary one. */
export function decodePieceList(bytes: Uint8Array): PieceList | undefined {
  if (!beginsLikeList(bytes)) return undefined;
  const end = bytes.indexOf(0x0a);
  const mark = new TextDecoder().decode(bytes.subarray(0, end < 0 || end > 64 ? 64 : end));
  if (end < 0 || mark !== LIST_MARK + LIST_VERSION) {
    throw new S5EncryptedFileError(
      "The list of pieces of this file has a form this version cannot read; the app needs a newer version of S5.js",
      "unknown-version"
    );
  }
  let raw: any;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(end + 1)));
  } catch {
    throw damaged("its list of pieces is not readable");
  }
  const bad = (what: string) => damaged(`its list of pieces has a wrong ${what}`);
  const isSize = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (typeof raw !== "object" || raw === null) throw bad("form");
  const { size, encryptedSize, padding, key, pieces } = raw;
  if (!isSize(size) || !isSize(encryptedSize) || !isSize(padding) || padding > CHUNK_SIZE) throw bad("size");
  if (typeof key !== "string" || !HEX_32_BYTES.test(key)) throw bad("key");
  if (!Array.isArray(pieces) || pieces.length === 0) throw bad("number of pieces");
  let sum = 0;
  pieces.forEach((p, i) => {
    const last = i === pieces.length - 1;
    if (typeof p?.hash !== "string" || !HEX_32_BYTES.test(p.hash)) throw bad("hash");
    if (!isSize(p.size) || p.size <= TAG_SIZE || p.size > MAX_UPLOAD_SIZE) throw bad("size of a piece");
    if (!last && p.size % STORED_CHUNK_SIZE !== 0) throw bad("cut between two pieces");
    sum += p.size;
  });
  const chunks = Math.max(1, Math.ceil((size + padding) / CHUNK_SIZE));
  if (sum !== encryptedSize || sum !== size + padding + chunks * TAG_SIZE) throw bad("sum of sizes");
  return {
    size,
    encryptedSize,
    padding,
    key: hexToBytes(key),
    pieces: pieces.map((p) => ({ hash: hexToBytes(p.hash), size: p.size })),
  };
}

// --- The CID of an encrypted file --------------------------------------------------------------

/** `ae a6 12 1f`, hash, key, padding (4 bytes), then the CID of the content: `26 1f`, hash, size. */
export function buildEncryptedCid(p: {
  hash: Uint8Array;
  key: Uint8Array;
  padding: number;
  plainHash: Uint8Array;
  plainSize: number;
}): string {
  let size = encodeLittleEndian(p.plainSize, 8);
  while (size.length > 1 && size[size.length - 1] === 0) size = size.subarray(0, -1);
  return base64url.encode(
    new Uint8Array([
      CID_TYPE_ENCRYPTED, ALGORITHM_XCHACHA20POLY1305, CHUNK_SIZE_POWER, MULTIHASH,
      ...p.hash, ...p.key, ...encodeLittleEndian(p.padding, 4),
      CID_TYPE_RAW, MULTIHASH, ...p.plainHash, ...size,
    ])
  );
}

export function parseEncryptedCid(cid: string | Uint8Array): { hash: Uint8Array; key: Uint8Array; padding: number } {
  let b: Uint8Array;
  try {
    b = typeof cid === "string" ? Multibase.decodeString(cid) : cid;
  } catch {
    b = new Uint8Array(0);
  }
  const known =
    b.length >= 72 &&
    b[0] === CID_TYPE_ENCRYPTED &&
    (b[1] === ALGORITHM_XCHACHA20POLY1305 || b[1] === ALGORITHM_IN_OLD_DOCS) &&
    b[2] === CHUNK_SIZE_POWER &&
    (b[3] === MULTIHASH || b[3] === MULTIHASH_NEW);
  // The CID itself never goes into the message: it contains the key.
  if (!known) throw new S5EncryptedFileError("This is not the CID of an encrypted file", "invalid-cid");
  return { hash: b.slice(4, 36), key: b.slice(36, 68), padding: decodeLittleEndian(b.subarray(68, 72)) };
}
