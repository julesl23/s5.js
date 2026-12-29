/**
 * An independent reader for the tests, written from the description of the stored form that the
 * transcoder is built against. It uses nothing of `src/fs/encrypted-file.ts` on purpose: a mistake
 * there must not be able to hide itself.
 */
import { createDecipheriv } from "node:crypto";
import { hchacha } from "@noble/ciphers/chacha";
import { blake3 } from "@noble/hashes/blake3";

export const CHUNK = 262144;
export const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");
export function pattern(size: number, seed = 7): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + seed + (i >>> 13)) & 255;
  return out;
}

export type Stored = Map<string, Uint8Array>;

const words = (b: Uint8Array) => new Uint32Array(Uint8Array.from(b).buffer); // not b.slice(): a Buffer shares its memory
const SIGMA = words(new TextEncoder().encode("expand 32-byte k"));

/** XChaCha20-Poly1305 with Node's own cipher (S5.js uses another one). `undefined`: wrong key, number or bytes. */
export function decryptChunk(bytes: Uint8Array, key: Uint8Array, chunk: number): Buffer | undefined {
  const nonce = Buffer.alloc(24);
  nonce.writeBigUInt64LE(BigInt(chunk));
  const subkey = new Uint32Array(8);
  hchacha(SIGMA, words(key), words(nonce.subarray(0, 16)), subkey);
  const d = createDecipheriv("chacha20-poly1305", new Uint8Array(subkey.buffer), Buffer.concat([Buffer.alloc(4), nonce.subarray(16)]), { authTagLength: 16 });
  d.setAuthTag(bytes.subarray(-16));
  const plain = d.update(bytes.subarray(0, -16));
  try { d.final(); return plain; } catch { return undefined; }
}

export function decryptChunks(bytes: Uint8Array, key: Uint8Array, firstChunk: number): Buffer {
  const plain: Buffer[] = [];
  for (let at = 0, n = firstChunk; at < bytes.length; at += CHUNK + 16, n++) {
    const chunk = decryptChunk(bytes.subarray(at, at + CHUNK + 16), key, n);
    if (!chunk) throw new Error(`reader: chunk ${n} does not open`);
    plain.push(chunk);
  }
  return Buffer.concat(plain);
}

function load(stored: Stored, hash: string): Uint8Array {
  const bytes = stored.get(hash);
  if (!bytes) throw new Error(`reader: ${hash} is missing`);
  if (hexOf(blake3(bytes)) !== hash) throw new Error("reader: wrong hash");
  return bytes;
}

export interface Read { film: Buffer; list?: any; listText?: string; listKey?: Uint8Array }

export function readFilm(cid: string, stored: Stored): Read {
  if (cid[0] !== "u") throw new Error("reader: base64url expected");
  const b = Buffer.from(cid.slice(1), "base64url");
  if (b[0] !== 0xae || b[1] !== 0xa6 || b[2] !== 18 || b[3] !== 0x1f) throw new Error("reader: not an encrypted CID");
  const key = b.subarray(36, 68);
  const padded = decryptChunks(load(stored, hexOf(b.subarray(4, 36))), key, 0);
  const file = padded.subarray(0, padded.length - b.readUInt32LE(68));
  if (b[72] !== 0x26 || b[73] !== 0x1f || hexOf(b.subarray(74, 106)) !== hexOf(blake3(file))) throw new Error("reader: plain CID");
  const size = b.subarray(106).reduce((a, x, i) => a + x * 256 ** i, 0);
  if (size !== file.length) throw new Error("reader: size in the CID");
  if (!file.subarray(0, 13).equals(Buffer.from("S5.pro/pieces"))) return { film: file };

  const end = file.indexOf(10);
  if (file.subarray(0, end).toString() !== "S5.pro/pieces1") throw new Error("reader: version");
  const listText = file.toString("utf8");
  const list = JSON.parse(listText.slice(end + 1));
  if (list.pieces.reduce((a: number, p: any) => a + p.size, 0) !== list.encryptedSize) throw new Error("reader: sum");
  const parts: Buffer[] = [];
  let chunk = 0;
  for (const p of list.pieces) {
    const bytes = load(stored, p.hash);
    if (bytes.length !== p.size || p.size > 33554432) throw new Error("reader: size of a piece");
    parts.push(decryptChunks(bytes, Buffer.from(list.key, "hex"), chunk));
    chunk += Math.ceil(p.size / (CHUNK + 16));
  }
  const all = Buffer.concat(parts);
  if (all.length !== list.size + list.padding || all.subarray(list.size).some((x) => x !== 0)) throw new Error("reader: padding");
  return { film: all.subarray(0, list.size), list, listText, listKey: key };
}
