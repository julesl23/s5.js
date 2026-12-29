/**
 * Reading encrypted files of any size as a stream (beta.59). The real portal layer in front of a
 * portal in memory; most films are written by hand, so that wrong ones can be written too.
 */
import { describe, expect, test, vi } from "vitest";
import { buildEncryptedCid, encodePieceList, encryptChunks, layoutOf } from "../../../src/fs/encrypted-file.js";
import { openFileEncrypted, type OpenInternals } from "../../../src/fs/large-download.js";
import { uploadFileEncrypted } from "../../../src/fs/large-upload.js";
import { rejection } from "../../identity/helpers/portal-harness.js";
import { CHUNK, hexOf, pattern } from "./reader.js";
import { FakeUploads, PIECE, SMALL, session } from "./portal.js";

vi.setConfig({ testTimeout: 60000 });
const FAST: OpenInternals = { baseDelayMs: 10, maxDelayMs: 40, timeoutMs: 2000 };
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

async function setup() {
  const portal = new FakeUploads();
  const s = await session(portal);
  return {
    portal, ...s,
    upload: async (film: Uint8Array) => (await uploadFileEncrypted(s.api, new Blob([film as BlobPart]), {}, SMALL)).cid,
    open: (cid: string | Uint8Array, o = {}) => openFileEncrypted(s.api, cid, o, FAST),
    /** Store a decrypted file (e.g. a list) under a key, and give its CID. */
    put: async (plain: Uint8Array, key = crypto.getRandomValues(new Uint8Array(32))) => {
      const layout = layoutOf(plain.length);
      const e = await encryptChunks(s.api.crypto, new Blob([plain as BlobPart]), key, layout, 0, layout.chunks);
      portal.stored.set(hexOf(e.hash), new Uint8Array(await e.blob.arrayBuffer()));
      return buildEncryptedCid({ hash: e.hash, key, padding: layout.padding, plainHash: new Uint8Array(32), plainSize: plain.length });
    },
  };
}
const all = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream as any).arrayBuffer());

/** The pieces of a film as `uploadFileEncrypted` makes them, with the parts of its list. */
async function pieces(s: Awaited<ReturnType<typeof setup>>, film: Uint8Array) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const layout = layoutOf(film.length);
  const list = { size: film.length, encryptedSize: layout.encryptedSize, padding: layout.padding, key, pieces: [] as Array<{ hash: Uint8Array; size: number }> };
  for (let from = 0; from < layout.chunks; from += 2) {
    const e = await encryptChunks(s.api.crypto, new Blob([film as BlobPart]), key, layout, from, Math.min(from + 2, layout.chunks));
    s.portal.stored.set(hexOf(e.hash), new Uint8Array(await e.blob.arrayBuffer()));
    list.pieces.push({ hash: e.hash, size: e.blob.size });
  }
  return list;
}

describe("openFileEncrypted", () => {
  test("T6.1 T6.8 every size comes back, from pieces and from one file; size and number of pieces are known at once", async () => {
    await Promise.all([1, CHUNK, PIECE, PIECE + 1, 2 * PIECE - 1, 2 * PIECE, 3 * PIECE + 12345].map(async (size) => {
      const s = await setup();
      const film = pattern(size);
      const cid = await s.upload(film);
      for (const form of [cid, new Uint8Array(Buffer.from(cid.slice(1), "base64url"))]) {
        const f = await s.open(form);
        expect([size, f.size, f.pieces]).toEqual([size, size, Math.max(1, Math.ceil(size / PIECE))]);
        expect([size, same(await all(f.stream), film)]).toEqual([size, true]);
      }
    }));
  });

  test("T6.9 empty files, also as beta.58 stored them (chunk number -1)", async () => {
    const s = await setup();
    const f = await s.open(await s.upload(new Uint8Array(0)));
    expect([f.size, f.pieces, (await all(f.stream)).length]).toEqual([0, 1, 0]);

    const { encodeLittleEndian } = await import("../../../src/util/little_endian.js");
    const key = new Uint8Array(32).fill(5);
    const old = await s.api.crypto.encryptXChaCha20Poly1305(key, encodeLittleEndian(-1, 24), new Uint8Array(0));
    const hash = await s.api.crypto.hashBlake3(old);
    s.portal.stored.set(hexOf(hash), old);
    const e = await s.open(buildEncryptedCid({ hash, key, padding: 0, plainHash: new Uint8Array(32), plainSize: 0 }));
    expect([e.size, (await all(e.stream)).length]).toEqual([0, 0]);
  });

  test("T6.2 parallel: 1: a piece is loaded when the reader needs it, not before, and nothing is kept", async () => {
    const s = await setup();
    const cid = await s.upload(pattern(4 * PIECE));
    const f = await s.open(cid, { parallel: 1 });
    await new Promise((r) => setTimeout(r, 30));
    expect(s.portal.downloads).toHaveLength(1); // the list
    const reader = f.stream.getReader();
    const loaded: number[] = [];
    for (let chunk = 0; chunk < 8; chunk++) {
      expect((await reader.read()).value!.length).toBe(CHUNK);
      loaded.push(s.portal.downloads.length - 1);
    }
    expect(loaded).toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
    expect((await reader.read()).done).toBe(true);
    expect((s.api as any).blobCache.size).toBe(0);
  });

  test("T6.3 changed bytes, pieces in the wrong order, a wrong size: an error, and no wrong byte is handed out", async () => {
    const film = pattern(3 * PIECE + 5);
    const faults: Record<string, (l: any, s: any) => void> = {
      order: (l) => l.pieces.splice(0, 2, l.pieces[1], l.pieces[0]),
      key: (l) => (l.key = new Uint8Array(32)),
      size: (l, s) => { const [a, b] = l.pieces; s.portal.stored.set(hexOf(a.hash), s.portal.stored.get(hexOf(b.hash)).slice(0, CHUNK + 16)); l.checkSize = true; },
    };
    for (const [name, spoil] of Object.entries(faults)) {
      const s = await setup();
      const list = await pieces(s, film);
      spoil(list, s);
      const f = await s.open(await s.put(encodePieceList(list)), { giveUpAfterMs: 100 });
      const reader = f.stream.getReader();
      const e: any = await rejection(reader.read());
      // A blob with other bytes than its hash says is no answer for the portal layer: it never gets here.
      expect([name, e.code]).toEqual([name, name === "size" ? "S5_BLOB_UNAVAILABLE" : "S5_ENCRYPTED_FILE"]);
      expect(String(e)).not.toContain(hexOf(list.key));
    }
  });

  test("T6.3 a blob that is shorter than the list says", async () => {
    const s = await setup();
    const list = await pieces(s, pattern(3 * PIECE));
    const real = s.portal.stored.get(hexOf(list.pieces[1].hash))!;
    const short = real.slice(0, CHUNK + 16);
    const hash = await s.api.crypto.hashBlake3(short);
    s.portal.stored.set(hexOf(hash), short);
    list.pieces[1].hash = hash;
    const f = await s.open(await s.put(encodePieceList(list)));
    const reader = f.stream.getReader();
    await reader.read(); await reader.read();
    expect(await rejection(reader.read())).toMatchObject({ code: "S5_ENCRYPTED_FILE", reason: "damaged" });
  });

  test("T6.3 a piece the portal says it does not have ends it at once, as a typed error", async () => {
    const s = await setup();
    const cid = await s.upload(pattern(3 * PIECE));
    const f = await s.open(cid);
    s.portal.stored.delete(s.portal.requests[1].hash);
    const t = Date.now();
    expect((await rejection(all(f.stream)))).toMatchObject({ code: "S5_BLOB_NOT_FOUND", retryable: false });
    expect(Date.now() - t).toBeLessThan(1500);
  });

  test("T6.4 an outage is waited out, also a long one; in the end it gives up with the last error", async () => {
    const s = await setup();
    const film = pattern(3 * PIECE);
    const cid = await s.upload(film);
    s.portal.onDownload = (_hash, n) => (n >= 2 && n < 9 ? { status: n % 2 ? 503 : 502 } : undefined);
    expect(same(await all((await s.open(cid)).stream), film)).toBe(true);
    s.portal.onDownload = () => ({ status: 502 });
    expect(await rejection(s.open(cid, { giveUpAfterMs: 200 }))).toMatchObject({ code: "S5_BLOB_UNAVAILABLE", retryable: true });
  });

  test("T6.5 the signal and cancel() stop the request that is running, and nothing is asked again", async () => {
    for (const how of ["signal", "cancel", "signal while opening"]) {
      const s = await setup();
      const cid = await s.upload(pattern(3 * PIECE));
      const stop = new AbortController();
      const reason = new Error("player closed");
      const f = how === "signal while opening" ? undefined : await s.open(cid, { signal: stop.signal });
      const reader = f?.stream.getReader();
      s.portal.delayMs = 60_000;
      const asked = s.portal.downloads.length;
      const p = reader ? reader.read().catch((e) => e) : s.open(cid, { signal: stop.signal }).catch((e) => e);
      while (s.portal.downloads.length === asked) await new Promise((r) => setTimeout(r, 2));
      const t = Date.now();
      if (how === "cancel") {
        await reader!.cancel(reason);
        expect((await p).done).toBe(true);
      } else {
        stop.abort(reason);
        expect(await p).toMatchObject({ code: "S5_ABORTED", cause: reason });
      }
      await new Promise((r) => setTimeout(r, 100));
      expect(Date.now() - t).toBeLessThan(1500);
      expect(s.portal.downloads.length).toBe(asked + 1);
    }
  });

  test("T6.5 a file that is not in pieces: the signal stops reading too", async () => {
    const s = await setup();
    const stop = new AbortController();
    const f = await s.open(await s.upload(pattern(PIECE)), { signal: stop.signal });
    expect(f.pieces).toBe(1);
    const reader = f.stream.getReader();
    expect((await reader.read()).value).toHaveLength(CHUNK);
    const reason = new Error("player closed");
    stop.abort(reason);
    expect(await rejection(reader.read())).toMatchObject({ code: "S5_ABORTED", cause: reason });
  });

  test("T6.6 a list of a newer version, a wrong CID: refused before a piece is loaded", async () => {
    const s = await setup();
    const newer = await s.put(new TextEncoder().encode("S5.pro/pieces2\n{}"));
    expect(await rejection(s.open(newer))).toMatchObject({ reason: "unknown-version" });
    expect(await rejection(s.open("zsomething"))).toMatchObject({ reason: "invalid-cid" });
    const wrongKey = Buffer.from((await s.upload(pattern(1000))).slice(1), "base64url");
    wrongKey[40] ^= 1;
    expect(await rejection(s.open(new Uint8Array(wrongKey)))).toMatchObject({ reason: "damaged" });
  });

  test("no listener stays on a signal that lives long", async () => {
    const s = await setup();
    const cid = await s.upload(pattern(3 * PIECE));
    const life = new AbortController();
    let n = 0;
    const add = life.signal.addEventListener.bind(life.signal), remove = life.signal.removeEventListener.bind(life.signal);
    (life.signal as any).addEventListener = (...a: any) => { n++; (add as any)(...a); };
    (life.signal as any).removeEventListener = (...a: any) => { n--; (remove as any)(...a); };
    await all((await s.open(cid, { signal: life.signal })).stream);
    expect(n).toBe(0);
  });
});
