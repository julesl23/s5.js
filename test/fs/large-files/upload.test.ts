/**
 * Large encrypted files from end to end (beta.59): the real portal layer in front of a portal in
 * memory. What is stored is read back by the independent reader only.
 */
import { describe, expect, test, vi } from "vitest";
import { isS5EncryptedFileError } from "../../../src/fs/errors.js";
import { uploadFileEncrypted, type UploadInternals } from "../../../src/fs/large-upload.js";
import type { UploadFileOptions, UploadFileProgress } from "../../../src/fs/large-upload.js";
import { rejection } from "../../identity/helpers/portal-harness.js";
import { CHUNK, hexOf, pattern, readFilm } from "./reader.js";
import { FakeUploads, PIECE, SMALL, session, uniqueHost } from "./portal.js";

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

vi.setConfig({ testTimeout: 60000 });

async function start(opts: { portal?: FakeUploads; api?: any } = {}) {
  const portal = opts.portal ?? new FakeUploads();
  const s = await session(portal, opts.api);
  const upload = (film: Blob | Uint8Array, o: UploadFileOptions = {}, i: UploadInternals = {}) =>
    uploadFileEncrypted(s.api, film instanceof Blob ? film : new Blob([film as BlobPart]), o, { ...SMALL, ...i });
  return { portal, ...s, upload };
}

describe("what is stored", () => {
  test("T4.1 T4.2 every edge size comes back byte for byte; one file up to the limit, a list above it", async () => {
    const sizes = [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, PIECE - 1, PIECE, PIECE + 1, 3 * CHUNK, 2 * PIECE - 1, 2 * PIECE, 2 * PIECE + 1, 5 * PIECE + 12345];
    await Promise.all(sizes.map(async (size) => {
      const { portal, upload } = await start();
      const film = pattern(size);
      const r = await upload(film);
      const read = readFilm(r.cid, portal.stored);
      expect([size, same(read.film, film), r.fileSize]).toEqual([size, true, size]);
      const pieces = Math.max(1, Math.ceil(size / PIECE));
      expect([size, r.pieces, read.list?.pieces.length]).toEqual([size, pieces, pieces === 1 ? undefined : pieces]);
      expect(portal.requests).toHaveLength(pieces === 1 ? 1 : pieces + 1);
      if (read.list) {
        expect(Object.keys(read.list)).toEqual(["size", "encryptedSize", "padding", "key", "pieces"]);
        expect(read.listText).toBe(`S5.pro/pieces1\n${JSON.stringify(read.list)}`);
        expect(read.list.pieces.slice(0, -1).every((p: any) => p.size === 2 * (CHUNK + 16))).toBe(true);
      }
    }));
  });

  test("T8.18 the length of a film goes into the list if the app gives it, and only then", async () => {
    const film = pattern(3 * PIECE);
    const { portal, upload } = await start();
    const read = readFilm((await upload(film, { duration: 7199.96 })).cid, portal.stored);
    expect(read.list.duration).toBe(7199.96);
    expect(read.listText).toMatch(/,"duration":7199.96,"pieces":\[/);
    expect(same(read.film, film)).toBe(true);
    // An app reads it as before.
    const { openFileEncrypted } = await import("../../../src/fs/large-download.js");
    const s = await session(portal);
    const cid = (await uploadFileEncrypted(s.api, new Blob([film as BlobPart]), { duration: 1 }, SMALL)).cid;
    expect(same(new Uint8Array(await new Response((await openFileEncrypted(s.api, cid)).stream as any).arrayBuffer()), film)).toBe(true);
    // A film in one piece has no list.
    expect((await upload(pattern(1000), { duration: 5 })).pieces).toBe(1);
  });

  test("T8.18 a length that is no length is refused before anything is sent", async () => {
    const { portal, upload } = await start();
    for (const duration of [NaN, Infinity, 0, -1, "60" as any, null as any]) {
      expect(await rejection(upload(pattern(3 * PIECE), { duration }))).toBeInstanceOf(RangeError);
    }
    expect(portal.requests).toEqual([]);
  });

  test("T4.1 with the real sizes: one file up to 33,554,432 stored bytes, above that 127 chunks per piece", async () => {
    for (const [size, sizes] of [[33552384, [33554432]], [33552385, [33294320, 262160]]] as const) {
      const { portal, api } = await start();
      const film = pattern(size);
      const r = await uploadFileEncrypted(api, new Blob([film as BlobPart]));
      expect(r.pieces).toBe(sizes.length);
      expect(portal.requests.map((q) => q.bytes.length).filter((n) => n > 100000).sort((a, b) => b - a)).toEqual([...sizes]);
      expect(same(readFilm(r.cid, portal.stored).film, film)).toBe(true);
    }
  }, 30000);

  test("the parts of the result build the same CID as uploadBlobEncrypted's do", async () => {
    const { upload } = await start();
    for (const size of [1000, 3 * PIECE]) {
      const r = await upload(pattern(size));
      const b = Buffer.from(r.cid.slice(1), "base64url");
      const le = Buffer.alloc(4);
      le.writeUInt32LE(r.padding);
      expect(hexOf(b.subarray(0, 106))).toBe(
        "aea6121f" + hexOf(r.encryptedBlobHash) + hexOf(r.encryptionKey) + hexOf(le) + "261f" + hexOf(r.hash));
      expect(b.subarray(106).reduce((a, x, i) => a + x * 256 ** i, 0)).toBe(r.size);
    }
  });

  test("T4.2 a small file that begins like a list is stored with a list, so that no reader takes it for one", async () => {
    const { portal, upload } = await start();
    const film = new TextEncoder().encode('S5.pro/pieces1\n{"size":5}');
    const r = await upload(film);
    expect(r.pieces).toBe(1);
    const read = readFilm(r.cid, portal.stored);
    expect(read.list.pieces).toHaveLength(1);
    expect(same(read.film, film)).toBe(true);
  });

  test("T4.10 every upload has new keys, and the list never the key of its film", async () => {
    const { portal, upload } = await start();
    const film = pattern(3 * PIECE);
    const keys = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const read = readFilm((await upload(film)).cid, portal.stored);
      keys.add(read.list.key).add(hexOf(read.listKey!));
    }
    expect(keys.size).toBe(4);
    expect(new Set(portal.requests.map((r) => r.hash)).size).toBe(portal.requests.length);
  });
});

describe("trouble on the way", () => {
  const film = pattern(8 * PIECE + 777);

  test("T4.4 lost connections, lost answers, 502, 503 with Retry-After: only what failed is sent again", async () => {
    const { portal, upload } = await start();
    const faults: any = { 1: "lost", 4: { status: 503, headers: { "Retry-After": "0" } }, 6: { status: 502 }, 8: "stored-but-answer-lost" };
    portal.onUpload = (r) => faults[r.n];
    const states = new Set<string>();
    const r = await upload(film, { onProgress: (p) => states.add(p.state) });
    expect(same(readFilm(r.cid, portal.stored).film, film)).toBe(true);
    const failed = Object.keys(faults).length;
    expect(portal.requests).toHaveLength(9 + 1 + failed);
    expect(new Set(portal.requests.map((q) => q.hash)).size).toBe(10); // sent again: the same bytes
    expect(states).toEqual(new Set(["uploading", "waiting"]));
  });

  test("T4.3 T4.12 three at once by default, and nothing is kept in memory", async () => {
    const { portal, api, upload } = await start();
    portal.delayMs = 15;
    await upload(film);
    expect(portal.mostAtOnce).toBe(3);
    expect((api as any).blobCache.size).toBe(0);
    const one = await start();
    one.portal.delayMs = 5;
    await one.upload(film, { parallel: 1 });
    expect(one.portal.mostAtOnce).toBe(1);
    for (const bad of [0, 7, 1.5, NaN]) expect(await rejection(one.upload(film, { parallel: bad }))).toBeInstanceOf(RangeError);
  });

  test("T4.6 413 and 401 end the upload with the portal's own error", async () => {
    for (const status of [413, 401]) {
      const { portal, upload } = await start();
      portal.delayMs = 20;
      portal.onUpload = (r) => (r.n === 2 ? { status } : undefined);
      const e = await rejection(upload(film));
      expect(e).toMatchObject({ code: "S5_PORTAL_ERROR", status, reason: "rejected", retryable: false });
      expect(portal.running).toBe(0);
      const sent = portal.requests.length;
      await new Promise((r) => setTimeout(r, 80));
      expect(portal.requests).toHaveLength(sent);
    }
  });

  test("T4.8 T4.15 cancelling: S5AbortError with the reason, nothing runs on, the app's next save is sent", async () => {
    const { portal, api, upload } = await start();
    portal.onUpload = (r) => (r.n >= 3 && r.n < 6 ? "silent" : undefined);
    const stop = new AbortController();
    const p = rejection(upload(film, { signal: stop.signal }));
    while (portal.requests.length < 6) await new Promise((r) => setTimeout(r, 2));
    const reason = new Error("signed out");
    const t = Date.now();
    stop.abort(reason);
    expect(await p).toMatchObject({ code: "S5_ABORTED", cause: reason });
    expect(Date.now() - t).toBeLessThan(1000); // stopped, not waited for until their time limit of 2 s
    expect(portal.requests.slice(3, 6).map((r) => r.aborted)).toEqual([true, true, true]);
    expect(portal.running).toBe(0);
    await api.uploadBlob(new Blob(["a save of the app"]));
    expect(portal.requests).toHaveLength(7);
  });

  test("T4.9 progress never goes back, ends complete, and a callback that throws does no harm", async () => {
    const { portal, upload } = await start();
    portal.onUpload = (r) => (r.n === 3 ? "lost" : undefined);
    const seen: UploadFileProgress[] = [];
    await upload(film, { onProgress: (p) => { seen.push(p); throw new Error("the app's mistake"); } });
    const bytes = seen.map((p) => p.uploadedBytes);
    expect(bytes).toEqual([...bytes].sort((a, b) => a - b));
    expect(seen[0]).toEqual({ state: "uploading", uploadedBytes: 0, totalBytes: film.length, uploadedPieces: 0, totalPieces: 9 });
    expect(seen[seen.length - 1]).toEqual({ state: "uploading", uploadedBytes: film.length, totalBytes: film.length, uploadedPieces: 9, totalPieces: 9 });
    expect(seen.find((p) => p.state === "waiting")!.retryInMs).toBeGreaterThan(0);
  });

  test("T4.11 a file that changes while it is being sent: no number is sent with two contents", async () => {
    const { portal, upload } = await start();
    let bytes = pattern(4 * PIECE);
    const changing: any = { size: bytes.length, slice: (a: number, b: number) => new Blob([bytes.slice(a, b) as BlobPart]) };
    Object.setPrototypeOf(changing, Blob.prototype);
    Object.defineProperty(changing, "size", { value: bytes.length });
    portal.onUpload = (r) => { if (r.n !== 1) return undefined; bytes = pattern(4 * PIECE, 99); return "lost"; };
    const e = await rejection(upload(changing, { parallel: 1 }));
    expect(isS5EncryptedFileError(e) && e.reason).toBe("file-changed");
    expect(portal.requests).toHaveLength(2); // piece 0, piece 1; piece 1 with other bytes was not sent
  });

  test("T4.11 a file that cannot be read any more, or has become shorter", async () => {
    for (const read of [() => { throw new DOMException("gone", "NotReadableError"); }, async () => new ArrayBuffer(5)]) {
      const { portal, upload } = await start();
      const film: any = { slice: () => ({ arrayBuffer: read }) };
      Object.setPrototypeOf(film, Blob.prototype);
      Object.defineProperty(film, "size", { value: 4 * PIECE });
      const e = await rejection(upload(film));
      expect(isS5EncryptedFileError(e) && e.reason).toBe("file-changed");
      expect(portal.requests).toEqual([]);
    }
  });

  test("T4.7 gives up in the end, with the last error of the portal", async () => {
    const { portal, upload } = await start();
    portal.onUpload = () => "lost";
    expect(await rejection(upload(film, { giveUpAfterMs: 300 }))).toMatchObject({ code: "S5_PORTAL_ERROR", retryable: true });
    expect(portal.requests.length).toBeGreaterThan(3);
  });

  test("T4.14 all pieces and the list go to one portal", async () => {
    const portal = new FakeUploads();
    const s = await session(portal);
    s.api.setPortalAuth(`https://${uniqueHost()}`, "token");
    const hosts = new Set<string>();
    const plain = portal.fetch;
    (s.api as any).httpClientCache = { FormData, fetch: (u: string, i: any) => { hosts.add(new URL(u).host); return plain(u, i); } };
    portal.onUpload = (r) => (r.n === 2 ? { status: 503, headers: { "Retry-After": "0" } } : undefined);
    await uploadFileEncrypted(s.api, new Blob([film as BlobPart]), {}, SMALL);
    expect([...hosts]).toEqual([s.host]);
  });

  test("no portal account: an error at once", async () => {
    const { api, upload, portal } = await start();
    (api as any).accountConfigs = {};
    expect(String(await rejection(upload(film)))).toMatch(/No portals available/);
    expect(portal.requests).toEqual([]);
  });
});
