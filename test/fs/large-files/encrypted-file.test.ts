/**
 * The stored form of encrypted files (beta.59): chunks, padding, the list of pieces, the CID.
 * Everything here is frozen: films, and the programs that read them, depend on every byte.
 */
import { describe, expect, test, vi } from "vitest";
import { xchacha20poly1305 } from "@noble/ciphers/chacha";
import { JSCryptoImplementation } from "../../../src/api/crypto/js.js";
import { FS5 } from "../../../src/fs/fs5.js";
import {
  CHUNKS_PER_PIECE,
  buildEncryptedCid,
  decodePieceList,
  decryptFile,
  encodePieceList,
  encryptChunks,
  layoutOf,
  parseEncryptedCid,
} from "../../../src/fs/encrypted-file.js";
import { isS5EncryptedFileError } from "../../../src/fs/errors.js";
import { CHUNK, decryptChunks, hexOf, readFilm } from "./reader.js";

vi.setConfig({ testTimeout: 60000 }); // much encryption, and the machine may be busy

const plainOf = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 255);

/** FS5 over a store in memory; every random key is `fill`, so the output can be compared. */
function memory(fill?: number) {
  const crypto = new JSCryptoImplementation();
  if (fill !== undefined) crypto.generateSecureRandomBytes = (n: number) => new Uint8Array(n).fill(fill);
  const stored = new Map<string, Uint8Array>();
  const api: any = {
    crypto,
    uploadBlob: async (b: Blob) => {
      const bytes = new Uint8Array(await b.arrayBuffer());
      const hash = await crypto.hashBlake3(bytes);
      stored.set(hexOf(hash), bytes);
      return { hash: new Uint8Array([0x1e, ...hash]), size: b.size };
    },
    downloadBlobAsBytes: async (hash: Uint8Array) => {
      const bytes = stored.get(hexOf(hash.slice(-32)));
      if (!bytes) throw new Error("Blob not found: 404 not found");
      return bytes;
    },
  };
  return { crypto, stored, fs: new FS5(api) };
}

/** Made with the published beta.58, key = 32 times 0x09: size → stored size, padding, hash of the stored file, hash of the content. */
const BETA58: Record<number, [number, number, string, string]> = {
  1: [4096, 4079, "f6106acb8b3cf14ea302b0b4ed1b79c6f13592644e01de53b5e1ef59f490221c", "448bd8dd9624154a690f8e84dc52d6f633ba7cd545c4d3c9b4e0f6a2f6fa71f4"],
  5000: [8192, 3176, "d840d74e1d1063a73926d9e13a515331dc21cf0f900258ed263f87a4621b065e", "a3d69d42e4f8b44ec13499a8c2d7bec15bd61e33716dce27a725ae331dc18165"],
  262143: [262160, 1, "4458c3ef081b8be3108586e125b1a14b28a22494c4eedfe23ecd94a2b97dfe63", "3e36dc36036afaf88711402efa754bb67771c62effc9d89fa55107293db8eca7"],
  262145: [278528, 16351, "b495151c683f6013a1af0fd3b8d0cd844eb968d36ee427c56162c4c8e1f92379", "25d4a2002d722ddc371e9dacaec2d18d02ec438d503331abf26b3b507db29850"],
  1048566: [1048640, 10, "800ac604283f4ce36628f6c0a547f82faa4aac6e88545459f927acffc1a12279", "5aa0078e6f30da6cfccf18ee3bf1fdcdf73faf2a6cb7f48775a0e5a64e39c042"],
  3000001: [3145728, 145535, "1db5c37d99a4dae4bf83e4c50e76909f518925fc54c383b64e68a1db0bd3d2be", "0877dd2f7b4af1b64140b0c9b5b5e16f90fe2e8d120d3cddd582667c86e3d62a"],
};
/** The same for sizes that are an exact multiple of a chunk, where beta.58 made the last chunk too large (F1). */
const BETA58_TOO_LARGE: Record<number, [number, string]> = {
  262144: [16368, "4da5532dc4f320b6a7812f8d8fd972b52e77e51866f0210e435e4151b1ca7771"],
  1048576: [65472, "1d15574b04a8b937bd759a0d11da7cb009500be45b9f11b3dfd080144e7e030e"],
};

/** What beta.58 stored for such a size: the padding inside the last chunk, which then exceeds 262,144 bytes. */
function beta58TooLarge(plain: Uint8Array, padding: number, key: Uint8Array): Buffer {
  const out: Buffer[] = [];
  const n = plain.length / CHUNK;
  for (let i = 0; i < n; i++) {
    const nonce = new Uint8Array(24);
    nonce[0] = i;
    const part = Buffer.from(plain.subarray(i * CHUNK, (i + 1) * CHUNK));
    out.push(Buffer.from(xchacha20poly1305(key, nonce).encrypt(i === n - 1 ? Buffer.concat([part, Buffer.alloc(padding)]) : part)));
  }
  return Buffer.concat(out);
}

const reasonOf = (f: () => unknown): string => {
  try { f(); } catch (e) {
    expect(isS5EncryptedFileError(e)).toBe(true);
    expect((e as Error).message).not.toMatch(/not found|does not exist|Path not found/);
    return (e as any).reason;
  }
  return "accepted";
};

describe("uploadBlobEncrypted keeps its stored form", () => {
  test("T2.1 same bytes as beta.58", async () => {
    for (const [size, [storedSize, padding, encrypted, plain]] of Object.entries(BETA58)) {
      const { fs, stored } = memory(9);
      const r = await fs.uploadBlobEncrypted(new Blob([plainOf(+size)]));
      expect([size, stored.get(encrypted)?.length, r.padding, hexOf(r.encryptedBlobHash), hexOf(r.hash), r.size, r.encryptionKey])
        .toEqual([size, storedSize, padding, encrypted, plain, +size, new Uint8Array(32).fill(9)]);
    }
  });

  test("T2.2 a size that is an exact multiple of a chunk gets no padding and can be read", async () => {
    for (const chunks of [1, 2, 4]) {
      const { fs, stored } = memory();
      const plain = plainOf(chunks * CHUNK);
      const r = await fs.uploadBlobEncrypted(new Blob([plain]));
      expect(r.padding).toBe(0);
      const bytes = stored.get(hexOf(r.encryptedBlobHash))!;
      expect(decryptChunks(bytes, r.encryptionKey, 0).equals(plain)).toBe(true);
      expect(Buffer.from(await fs.downloadAndDecryptBlob(r.encryptedBlobHash, r.encryptionKey, plain.length)).equals(plain)).toBe(true);
    }
  });

  test("T2.3 what beta.58 stored for such a size is read", async () => {
    const key = new Uint8Array(32).fill(9);
    for (const [size, [padding, hash]] of Object.entries(BETA58_TOO_LARGE)) {
      const { fs, crypto, stored } = memory();
      const plain = plainOf(+size);
      const bytes = beta58TooLarge(plain, padding, key);
      expect(hexOf(await crypto.hashBlake3(bytes))).toBe(hash); // really what beta.58 stored
      stored.set(hash, bytes);
      expect(Buffer.from(await fs.downloadAndDecryptBlob(Buffer.from(hash, "hex"), key, +size)).equals(plain)).toBe(true);
      expect(Buffer.from(await decryptFile(crypto, bytes, key, padding)).equals(plain)).toBe(true);
    }
  });

  test("T2.4 an empty file", async () => {
    const { fs, stored, crypto } = memory();
    const r = await fs.uploadBlobEncrypted(new Blob([]));
    const bytes = stored.get(hexOf(r.encryptedBlobHash))!;
    expect(bytes.length).toBe(4096);
    expect(decryptChunks(bytes, r.encryptionKey, 0).equals(Buffer.alloc(r.padding))).toBe(true);
    expect((await decryptFile(crypto, bytes, r.encryptionKey, r.padding)).length).toBe(0);
    expect((await fs.downloadAndDecryptBlob(r.encryptedBlobHash, r.encryptionKey, 0)).length).toBe(0);
  });
});

/** Made by the writer of the sample that the transcoder is built against, not by this library. */
const EXAMPLE = {
  size: 40000003,
  text:
    'S5.pro/pieces1\n{"size":40000003,"encryptedSize":40110480,"padding":108029,' +
    '"key":"0909090909090909090909090909090909090909090909090909090909090909","pieces":[' +
    '{"hash":"bba7ba36cd3b42737a4d72d0aacdc5711ef5a3cff062083c79e85a0ec4b55bc5","size":33294320},' +
    '{"hash":"bc81150c066adfcdf3fbe21be326993f91db88536f46548b7d1cc51b213d1c11","size":6816160}]}',
  cid: "urqYSH8hAekEnzpEtDWBLZ6-J3sxqylciSjP3n1H5sejZLdKoCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgqbDgAAJh8jZu7qG8r1GBWHTBgWw-gy92bNd6wFg67tge5_rWD6yVUB",
};

describe("the list of pieces", () => {
  test("T2.5 pieces, list and CID equal the frozen example", async () => {
    const { crypto } = memory();
    const film = new Blob([plainOf(EXAMPLE.size)]);
    const key = new Uint8Array(32).fill(9);
    const layout = layoutOf(EXAMPLE.size);
    expect(layout).toEqual({ size: 40000003, chunks: 153, padding: 108029, encryptedSize: 40110480 });
    const pieces = [];
    for (let from = 0; from < layout.chunks; from += CHUNKS_PER_PIECE) {
      const { blob, hash } = await encryptChunks(crypto, film, key, layout, from, Math.min(layout.chunks, from + CHUNKS_PER_PIECE));
      pieces.push({ hash, size: blob.size });
    }
    const list = encodePieceList({ size: layout.size, encryptedSize: layout.encryptedSize, padding: layout.padding, key, pieces });
    expect(new TextDecoder().decode(list)).toBe(EXAMPLE.text);

    const listKey = new Uint8Array(32).fill(10);
    const listLayout = layoutOf(list.length);
    const { blob, hash } = await encryptChunks(crypto, new Blob([list as BlobPart]), listKey, listLayout, 0, 1);
    const cid = buildEncryptedCid({ hash, key: listKey, padding: listLayout.padding, plainHash: await crypto.hashBlake3(list), plainSize: list.length });
    expect(cid).toBe(EXAMPLE.cid);
    const stored = new Map([[hexOf(hash), new Uint8Array(await blob.arrayBuffer())]]);
    expect(() => readFilm(cid, stored)).toThrow(/bba7ba36.* is missing/); // the reader got as far as the pieces
  });

  const good = () => JSON.parse(EXAMPLE.text.slice(15));
  const read = (list: unknown, mark = "S5.pro/pieces1") => decodePieceList(new TextEncoder().encode(`${mark}\n${JSON.stringify(list)}`));

  test("T2.6 reads a list and ignores fields it does not know", () => {
    const l = read({ ...good(), later: { x: 1 } })!;
    expect([l.size, l.encryptedSize, l.padding, hexOf(l.key)]).toEqual([40000003, 40110480, 108029, "09".repeat(32)]);
    expect(l.pieces.map((p) => [hexOf(p.hash), p.size])).toEqual(good().pieces.map((p: any) => [p.hash, p.size]));
    expect(decodePieceList(new TextEncoder().encode("an ordinary file"))).toBeUndefined();
    expect(decodePieceList(new Uint8Array(0))).toBeUndefined();
    expect(decodePieceList(new TextEncoder().encode("S5.pro/piece"))).toBeUndefined();
  });

  test("T2.6 refuses a list that cannot be right, before anything is loaded", () => {
    const damaged: Array<[string, (l: any) => void]> = [
      ["sum", (l) => { l.pieces.pop(); }],
      ["size of the film", (l) => { l.size -= 1; }],
      ["negative size", (l) => { l.size = -1; }],
      ["unsafe number", (l) => { l.size = 2 ** 60; }],
      ["text as number", (l) => { l.padding = "108029"; }],
      ["padding larger than a chunk", (l) => { l.padding += 262144; l.size -= 262144; }],
      ["key too short", (l) => { l.key = "09"; }],
      ["key not hex", (l) => { l.key = "zz".repeat(32); }],
      ["hash not hex", (l) => { l.pieces[0].hash = "zz".repeat(32); }],
      ["no pieces", (l) => { l.pieces = []; }],
      ["pieces is not a list", (l) => { l.pieces = { length: 1 }; }],
      ["cut inside a chunk", (l) => { l.pieces[0].size -= 1; l.pieces[1].size += 1; }],
      ["piece too large", (l) => { l.pieces = [{ hash: l.pieces[0].hash, size: l.encryptedSize }]; }],
      ["empty piece", (l) => { l.pieces.push({ hash: l.pieces[0].hash, size: 0 }); }],
    ];
    for (const [name, change] of damaged) {
      const l = good();
      change(l);
      expect([name, reasonOf(() => read(l))]).toEqual([name, "damaged"]);
    }
    expect(reasonOf(() => read(null))).toBe("damaged");
    expect(reasonOf(() => decodePieceList(new TextEncoder().encode("S5.pro/pieces1\n{")))).toBe("damaged");
    for (const mark of ["S5.pro/pieces2", "S5.pro/pieces10", "S5.pro/pieces", "S5.pro/pieces1 "]) {
      expect([mark, reasonOf(() => read(good(), mark))]).toEqual([mark, "unknown-version"]);
    }
    expect(reasonOf(() => decodePieceList(new TextEncoder().encode("S5.pro/pieces1")))).toBe("unknown-version");
  });
});

describe("the encrypted CID", () => {
  test("T6.6 T6.7 reads every form in use and refuses the rest", () => {
    const bytes = Buffer.from(EXAMPLE.cid.slice(1), "base64url");
    const want = { hash: bytes.subarray(4, 36).toString("hex"), key: "0a".repeat(32), padding: 3739 };
    const got = (cid: string | Uint8Array) => { const c = parseEncryptedCid(cid); return { hash: hexOf(c.hash), key: hexOf(c.key), padding: c.padding }; };
    const with1 = (i: number, v: number) => { const b = Uint8Array.from(bytes); b[i] = v; return b; };
    expect(got(EXAMPLE.cid)).toEqual(want);
    expect(got(bytes)).toEqual(want);
    expect(got(with1(1, 0x01))).toEqual(want); // the byte API.md gave until beta.58
    expect(got(with1(3, 0x1e))).toEqual(want);
    expect(got(bytes.subarray(0, 72))).toEqual(want); // without the plain CID
    for (const bad of ["", "u", "hello", "urq", EXAMPLE.cid.slice(0, 40), with1(0, 0x26), with1(1, 0x02), with1(2, 17), with1(3, 0x12), bytes.subarray(0, 71)]) {
      expect(reasonOf(() => parseEncryptedCid(bad as any))).toBe("invalid-cid");
    }
  });

  test("a wrong key or a changed byte is reported as damaged", async () => {
    const { crypto, fs, stored } = memory();
    const r = await fs.uploadBlobEncrypted(new Blob([plainOf(300000)]));
    const bytes = stored.get(hexOf(r.encryptedBlobHash))!;
    const reason = (p: Promise<unknown>) => p.then(() => "accepted", (e) => (isS5EncryptedFileError(e) ? e.reason : String(e)));
    expect(await reason(decryptFile(crypto, bytes, new Uint8Array(32), r.padding))).toBe("damaged");
    const changed = bytes.slice();
    changed[270000] ^= 1;
    expect(await reason(decryptFile(crypto, changed, r.encryptionKey, r.padding))).toBe("damaged");
    expect(await reason(decryptFile(crypto, bytes, r.encryptionKey, 10 ** 7))).toBe("damaged");
  });
});
