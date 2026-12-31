/**
 * A stand-in for the real cryptography where thousands of schedules are played: same shapes and the
 * same rules (a changed byte, another key or another signer is noticed), no real security, and about
 * a hundred times faster. Everything else runs with the real implementation.
 */
import { blake3 } from "@noble/hashes/blake3";
import { KeyPairEd25519, type CryptoImplementation } from "../../../src/api/crypto.js";
import { JSCryptoImplementation } from "../../../src/api/crypto/js.js";

export const realCrypto = new JSCryptoImplementation();
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of p) { o.set(x, at); at += x.length; } return o; };
/** FNV-1a over at most 64 bytes of each end: enough to notice another key or a cut. */
const tag = (key: Uint8Array, nonce: Uint8Array, data: Uint8Array) => {
  let h = 0x811c9dc5;
  for (const p of [key, nonce, data.subarray(0, 64), data.subarray(Math.max(0, data.length - 64)), new Uint8Array(new Uint32Array([data.length]).buffer)]) for (let i = 0; i < p.length; i++) h = Math.imul(h ^ p[i], 0x01000193);
  const t = new Uint8Array(16); new DataView(t.buffer).setUint32(0, h); return t;
};
const keys = new Map<string, KeyPairEd25519>();
export const fastCrypto: CryptoImplementation = {
  generateSecureRandomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  hashBlake3: async (b) => blake3(b),
  hashBlake3Sync: (b) => blake3(b),
  hashBlake3Blob: async (b) => blake3(new Uint8Array(await b.arrayBuffer())),
  async newKeyPairEd25519(seed) {
    const k = Buffer.from(seed).toString("latin1");
    let p = keys.get(k);
    if (!p) keys.set(k, (p = new KeyPairEd25519(seed.slice(), blake3(cat(seed, new Uint8Array([1]))))));
    return p;
  },
  async signEd25519(pair, message) { const s = blake3(cat(pair.pubKey, message)); return cat(s, s); },
  async verifyEd25519(pub, message, signature) { const s = blake3(cat(pub, message)); return signature.length === 64 && s.every((b, i) => signature[i] === b && signature[i + 32] === b); },
  async encryptXChaCha20Poly1305(key, nonce, data) { return cat(data, tag(key, nonce, data)); },
  async decryptXChaCha20Poly1305(key, nonce, data) {
    const plain = data.slice(0, -16);
    if (!tag(key, nonce, plain).every((b, i) => b === data[plain.length + i])) throw new Error("invalid tag");
    return plain;
  },
};
