/**
 * Loading the next pieces while one is being read (beta.60). The first test on a real portal showed that
 * one piece at a time is slow. Loading ahead must change the speed and nothing else: not the order, not
 * what an error says or when it comes, and not how a portal in trouble is treated.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { PIECE_HEADERS_TIMEOUT_MS, openFileEncrypted, type OpenFileOptions, type OpenInternals } from "../../../src/fs/large-download.js";
import { uploadFileEncrypted } from "../../../src/fs/large-upload.js";
import { S5BlobUnavailableError } from "../../../src/identity/errors.js";
import { portalCooldownRemaining } from "../../../src/identity/portal-policy.js";
import { S5Node } from "../../../src/node/node.js";
import { rejection } from "../../identity/helpers/portal-harness.js";
import { CHUNK, hexOf, pattern } from "./reader.js";
import { FakeUploads, PIECE, SMALL, crypto, session } from "./portal.js";

vi.setConfig({ testTimeout: 60000 });
const FAST: OpenInternals = { baseDelayMs: 10, maxDelayMs: 40, timeoutMs: 2000 };
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const all = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream as any).arrayBuffer());

/** A stored film; `piece(hash)` is the number of a piece, -1 for the list. */
async function stored(count: number, extra = 0) {
  const portal = new FakeUploads();
  const s = await session(portal);
  const film = pattern(count * PIECE + extra);
  const cid = (await uploadFileEncrypted(s.api, new Blob([film as BlobPart]), { parallel: 1 }, SMALL)).cid;
  const order = portal.requests.map((r) => r.hash);
  return {
    portal, film, order, cid, ...s,
    piece: (hash: string) => { const n = order.indexOf(hash); return n === order.length - 1 ? -1 : n; },
    open: (o: OpenFileOptions = {}, internals: OpenInternals = {}) => openFileEncrypted(s.api, cid, o, { ...FAST, ...internals }),
  };
}

describe("reading ahead", () => {
  test("T8.1 whatever order the pieces arrive in, the film is right; never more than `parallel` at once", async () => {
    await Promise.all(([[undefined, 3], [1, 1], [2, 2], [6, 6]] as const).map(async ([parallel, most]) => {
      const s = await stored(12, 777);
      s.portal.beforeBody = (_h, n) => sleep([40, 1, 25, 5, 15][n % 5]);
      const f = await s.open(parallel === undefined ? {} : { parallel });
      expect(same(await all(f.stream), s.film)).toBe(true);
      expect([parallel, s.portal.mostDownloadsAtOnce]).toEqual([parallel, most]);
      expect(s.portal.downloads).toHaveLength(1 + 13); // the list, and every piece once
    }));
  });

  test("T8.2 T8.3 the first piece is loaded alone; a slow reader never has more than `parallel` pieces in memory", async () => {
    const s = await stored(7);
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    s.portal.beforeBody = (h) => (s.piece(h) === 0 ? first : Promise.resolve());
    const f = await s.open();
    await sleep(30);
    expect(s.portal.downloads).toHaveLength(1); // the list: nothing before the first read
    const reader = f.stream.getReader();
    const chunk = reader.read();
    await sleep(50);
    expect(s.portal.downloads.slice(1).map(s.piece)).toEqual([0]);
    release();
    expect((await chunk).value).toHaveLength(CHUNK);
    const seen: number[] = [];
    for (let n = 1; n < 14; n++) {
      await sleep(20);
      seen.push(s.portal.downloads.length - 1);
      await reader.read();
    }
    // Two chunks per piece: while piece n is handed out, n + 1 and n + 2 are loaded and no more.
    expect(seen).toEqual([3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 7, 7, 7]);
    expect((await reader.read()).done).toBe(true);
    expect((s.api as any).blobCache.size).toBe(0);
  });

  test("T8.4 a piece that fails ahead is loaded again in its turn, without an error or a pause for the reader", async () => {
    const s = await stored(6);
    const failed = new Set<number>();
    s.portal.onDownload = (h) => {
      const n = s.piece(h);
      if (n < 1 || failed.has(n)) return undefined;
      failed.add(n);
      return { status: 502 };
    };
    expect(same(await all((await s.open()).stream), s.film)).toBe(true);
    expect(failed.size).toBe(5);
  });

  test("T8.4 a failure ahead is not counted: with no room for any trouble at all the film still comes", async () => {
    const s = await stored(6);
    let failed = 0;
    s.portal.onDownload = (h) => (s.piece(h) === 2 && failed++ === 0 ? { status: 502 } : undefined);
    expect(same(await all((await s.open({ giveUpAfterMs: 1 })).stream), s.film)).toBe(true);
    expect(failed).toBe(2);
  });

  test("T8.4 a piece that is gone: everything before it is handed out first, then the error", async () => {
    const s = await stored(6);
    s.portal.stored.delete(s.order[3]);
    const reader = (await s.open()).stream.getReader();
    const got: Uint8Array[] = [];
    let error: any;
    for (;;) {
      try { got.push((await reader.read()).value!); await sleep(5); } catch (e) { error = e; break; }
    }
    expect(error).toMatchObject({ code: "S5_BLOB_NOT_FOUND", retryable: false });
    expect(same(Buffer.concat(got), s.film.subarray(0, 3 * PIECE))).toBe(true);
    const asked = s.portal.downloads.length;
    await sleep(60);
    expect(s.portal.downloads).toHaveLength(asked);
    expect(s.portal.downloading).toBe(0);
  });

  test("T8.5 trouble: one request at a time until a piece has come, and giving up is not sooner than with one", async () => {
    const tries: Record<number, number> = {};
    for (const parallel of [1, 3]) {
      const s = await stored(8);
      const f = await s.open({ parallel, giveUpAfterMs: 400 });
      const reader = f.stream.getReader();
      await reader.read();
      await sleep(30);
      const asked = s.portal.downloads.length;
      s.portal.onDownload = () => ({ status: 500 });
      let e: any;
      while (!e) await reader.read().then((r) => { if (r.done) e = "done"; }, (x) => (e = x));
      expect(e).toMatchObject({ code: "S5_BLOB_UNAVAILABLE", retryable: true });
      const after = s.portal.downloads.slice(asked).map(s.piece);
      // At most one burst ahead; from the first counted failure on only the piece the reader waits for.
      const waitedFor = after.at(-1)!;
      expect(after.slice(parallel).every((n) => n === waitedFor)).toBe(true);
      tries[parallel] = after.filter((n) => n === waitedFor).length;
    }
    expect(tries[3]).toBeGreaterThanOrEqual(tries[1] - 2);
    expect(tries[1]).toBeGreaterThan(3);
  });

  test("T8.6 a line too slow for three: one at a time, then more again", async () => {
    const s = await stored(14);
    let narrow = true;
    const atOnce: number[] = [];
    s.portal.beforeBody = async (h, _n, signal) => {
      if (s.piece(h) >= 0) atOnce.push(s.portal.downloading);
      await sleep(1);
      // Two or more share the line and none of them gets through in time.
      while (narrow && s.portal.downloading > 1 && !signal?.aborted) await sleep(5);
    };
    const f = await s.open({ giveUpAfterMs: 300 }, { timeoutMs: 400 }); // one time-out counted as trouble would end it
    const reader = f.stream.getReader();
    const got: Uint8Array[] = [];
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      got.push(r.value);
      // Piece 3 is loaded later than 1 and 2: it is still running when they have taken too long.
      if (got.length === 2) await sleep(200);
      if (got.length === 8) narrow = false;
    }
    expect(same(Buffer.concat(got), s.film)).toBe(true);
    // The first alone; 1, 2 and 3 together, too slow; then 1, 2 and 3 one after the other.
    expect(atOnce.slice(0, 7)).toEqual([1, 1, 2, 3, 1, 1, 1]);
    expect(Math.max(...atOnce.slice(7))).toBe(3);
    // 3 had the time left, but was stopped to make room for 1, which the reader waits for.
    expect(s.portal.downloads.filter((h) => s.piece(h) === 3)).toHaveLength(2);
  });

  test("T8.6 whichever of them is given up first, a time-out of requests that shared the line is not counted", async () => {
    const s = await stored(5);
    let slow = 3; // the first requests for pieces 1 and 2 are never answered with content; 2 is over first
    const real = s.api.downloadBlobAsBytes.bind(s.api);
    s.api.downloadBlobAsBytes = async (h, o) => {
      const n = s.piece(hexOf(h.slice(-32)));
      if ((n === 1 && slow & 1) || (n === 2 && slow & 2)) {
        slow &= n === 1 ? 2 : 1;
        await sleep(n === 1 ? 300 : 250);
        throw new S5BlobUnavailableError("slow", { cid: "", cached: false, attempts: [{ portal: "p", outcome: "timeout", status: 200 }] });
      }
      return real(h, o);
    };
    const f = await s.open({ giveUpAfterMs: 200 }, { timeoutMs: 400 });
    expect(same(await all(f.stream), s.film)).toBe(true);
    expect(slow).toBe(0);
  });

  test("T8.6 a time-out of a request that had the line to itself is counted", async () => {
    const s = await stored(3);
    s.portal.beforeBody = (h) => (s.piece(h) === 0 ? sleep(2 ** 30) : Promise.resolve());
    const at = Date.now();
    const f = await s.open({ giveUpAfterMs: 300 }, { timeoutMs: 400 });
    expect((await rejection(all(f.stream))).code).toBe("S5_BLOB_UNAVAILABLE");
    expect(Date.now() - at).toBeLessThan(700); // one time-out, not two
  });

  test("T8.7 cancel, the signal and an error stop everything that is being loaded; the next read is not refused", async () => {
    for (const how of ["cancel", "signal", "error"]) {
      const s = await stored(6);
      const stop = new AbortController();
      const f = await s.open({ signal: stop.signal, parallel: 4 });
      s.portal.beforeBody = (h) => (s.piece(h) >= 1 ? sleep(2 ** 30) : Promise.resolve());
      const reader = f.stream.getReader();
      expect((await reader.read()).value).toHaveLength(CHUNK);
      while (s.portal.downloading < 3) await sleep(2);
      const reason = new Error("player closed");
      if (how === "cancel") await reader.cancel(reason);
      else if (how === "signal") {
        stop.abort(reason);
        await sleep(20);
        expect(s.portal.downloading).toBe(0); // though nobody reads
        expect(await rejection(reader.read())).toMatchObject({ code: "S5_ABORTED", cause: reason });
      } else {
        // An error while handing out: the bytes of the running piece are damaged in memory.
        (s.api.crypto as any).decryptXChaCha20Poly1305 = async () => { throw new Error("invalid tag"); };
        expect((await rejection(reader.read())).code).toBe("S5_ENCRYPTED_FILE");
      }
      await sleep(20);
      const asked = s.portal.downloads.length;
      expect([how, s.portal.downloading]).toEqual([how, 0]);
      expect(portalCooldownRemaining(s.host, "download")).toBe(0);
      await sleep(60);
      expect(s.portal.downloads).toHaveLength(asked);
    }
  });

  test("T8.8 a stream nobody reads any more holds no listener on the app's signal", async () => {
    const s = await stored(6);
    const life = new AbortController();
    let n = 0;
    const add = life.signal.addEventListener.bind(life.signal), remove = life.signal.removeEventListener.bind(life.signal);
    (life.signal as any).addEventListener = (...a: any) => { n++; (add as any)(...a); };
    (life.signal as any).removeEventListener = (...a: any) => { n--; (remove as any)(...a); };
    const reader = (await s.open({ signal: life.signal })).stream.getReader();
    await reader.read();
    await sleep(50);
    expect(s.portal.downloads).toHaveLength(1 + 3);
    expect(n).toBe(0);
  });

  test("T8.9 parallel must be a whole number from 1 to 6", async () => {
    const s = await stored(3);
    for (const parallel of [0, 7, 1.5, NaN]) expect(await rejection(s.open({ parallel }))).toBeInstanceOf(RangeError);
    expect(s.portal.downloads).toHaveLength(0);
  });

  test("T8.10 a piece may take 8 s to begin; the list keeps the usual limit", async () => {
    const s = await stored(3);
    const seen: Array<[number, number | undefined]> = [];
    (s.api as any).node.downloadBlobAsBytes = async (h: Uint8Array, o: any) => {
      seen.push([s.piece(hexOf(h.slice(-32))), o?.headersTimeoutMs]);
      throw new Error("Blob not found: timeout");
    };
    expect(same(await all((await s.open()).stream), s.film)).toBe(true);
    expect(seen).toEqual([[-1, undefined], [0, 8000], [1, 8000], [2, 8000]]);
  });

  test("T8.13 a peer that never answers does not keep the next one from being asked", async () => {
    const bytes = pattern(1000);
    const hash = new Uint8Array([0x1f, ...(await crypto.hashBlake3(bytes))]);
    const node = new S5Node(crypto as any);
    (node as any).p2p = {
      isConnectedToNetwork: true,
      sendHashRequest: () => {},
      blobLocations: { get: () => [{ parts: ["https://dead.example"] }, { parts: ["https://alive.example"] }] },
    };
    const real = globalThis.fetch;
    vi.useFakeTimers();
    try {
      globalThis.fetch = (async (url: string) =>
        url.includes("dead") ? (vi.setSystemTime(Date.now() + 5), new Promise(() => {})) : { status: 200, arrayBuffer: async () => bytes.slice().buffer }) as any;
      const got = node.downloadBlobAsBytes(hash, { headersTimeoutMs: PIECE_HEADERS_TIMEOUT_MS }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(15000);
      expect(await got).toEqual(bytes);
    } finally {
      vi.useRealTimers();
      globalThis.fetch = real;
    }
  });

  test("T8.14 an API whose errors say nothing (no identity): what fails while sharing the line is tried once more alone", async () => {
    const s = await stored(12);
    let running = 0, failed = 0;
    const requests: number[] = [];
    const bare = {
      crypto: s.api.crypto,
      downloadBlobAsBytes: async (h: Uint8Array, o: { signal: AbortSignal }) => {
        const hash = hexOf(h.slice(-32));
        requests.push(s.piece(hash));
        running++;
        let crowded = false;
        try {
          for (let i = 0; i < 5; i++) {
            await sleep(2);
            o.signal.throwIfAborted();
            crowded ||= running > 1;
          }
        } finally {
          running--;
        }
        if (crowded && ++failed) throw new Error("Blob not found: body timeout after 60000ms");
        const bytes = s.portal.stored.get(hash);
        if (!bytes) throw new Error("Blob not found: timeout");
        return bytes.slice();
      },
    } as any;
    const cid = s.cid;
    expect(same(await all((await openFileEncrypted(bare, cid, {}, FAST)).stream), s.film)).toBe(true);

    expect(failed).toBeLessThanOrEqual(3); // one burst: it is not tried again after every three pieces

    s.portal.stored.delete(s.order[2]);
    requests.length = 0;
    expect(String(await rejection(all((await openFileEncrypted(bare, cid, {}, FAST)).stream)))).toMatch(/timeout/);
    expect(requests.filter((n) => n === 2).length).toBeLessThanOrEqual(3); // and then it ends
  });

  test("T8.15 the first piece shows how fast the line is: no more at once than can arrive in time", async () => {
    for (const [firstMs, most] of [[1100, 1], [800, 2], [100, 3]]) {
      const s = await stored(4);
      s.portal.beforeBody = (h) => sleep(s.piece(h) === 0 ? firstMs : 20);
      const f = await s.open(); // a piece has 2000 ms
      expect(same(await all(f.stream), s.film)).toBe(true);
      expect([firstMs, s.portal.mostDownloadsAtOnce]).toEqual([firstMs, most]);
    }
  });

  test("T8.16 memory: a piece that was handed out is let go before the next one is waited for", async () => {
    setFlagsFromString("--expose_gc");
    const gc = runInNewContext("gc") as () => void;
    for (const parallel of [1, 3]) {
      const s = await stored(7);
      const pieces: WeakRef<Uint8Array>[] = [];
      let most = 0;
      const api = {
        crypto: s.api.crypto,
        downloadBlobAsBytes: async (h: Uint8Array) => {
          const n = s.piece(hexOf(h.slice(-32)));
          await sleep(n % 3 === 1 ? 80 : 10); // the next two are there before it
          gc();
          const bytes = s.portal.stored.get(hexOf(h.slice(-32)))!.slice();
          if (n >= 0) {
            pieces.push(new WeakRef(bytes));
            most = Math.max(most, pieces.filter((p) => p.deref()).length);
          }
          return bytes;
        },
      } as any;
      const reader = (await openFileEncrypted(api, s.cid, { parallel }, FAST)).stream.getReader();
      while (!(await reader.read()).done);
      expect([parallel, most]).toEqual([parallel, parallel]);
    }
  });

  test("T8.17 a portal that takes fewer at once is not asked for more after every piece", async () => {
    const s = await stored(10);
    let running = 0, refused = 0;
    const real = s.portal.fetch;
    s.portal.fetch = async () => { throw new Error("not used"); };
    (s.api as any).httpClientCache = undefined;
    (s.api as any).getHttpClient = async () => ({
      FormData: globalThis.FormData,
      fetch: async (url: string, init: any) => {
        if (running >= 1) { refused++; return new Response("", { status: 503 }); }
        running++;
        try { await sleep(5); return await real(url, init); } finally { running--; }
      },
    });
    expect(same(await all((await s.open()).stream), s.film)).toBe(true);
    expect(refused).toBeLessThanOrEqual(5); // two at the start, then one more is tried after every three pieces
  });
});
