/**
 * Continuing an upload (beta.59). Two things must hold whatever happens in between: no piece number is
 * ever sent with two contents under one key, and a film is never put together from two versions.
 */
import "fake-indexeddb/auto";
import { describe, expect, test, vi } from "vitest";
import { isS5EncryptedFileError } from "../../../src/fs/errors.js";
import type { UploadFileProgress } from "../../../src/fs/large-upload.js";
import { UploadProgress } from "../../../src/fs/upload-progress.js";
import { rejection } from "../../identity/helpers/portal-harness.js";
import { Store, browser, expectOneContentPerNumber, numbersSent, fileOf, interrupted, same } from "./browser.js";
import { pattern, readFilm } from "./reader.js";
import { PIECE, newIdentity, uniqueHost } from "./portal.js";

vi.setConfig({ testTimeout: 60000 }); // much encryption, and the machine may be busy

describe("continuing", () => {
  const bytes = pattern(6 * PIECE + 999); // 7 pieces
  const film = fileOf(bytes);

  test("T5.1 T5.11 after the browser was closed only the missing pieces are sent", async () => {
    const b = await browser();
    await interrupted(b, film, 4);
    const before = b.portal.requests.length;
    const s = await b.open();
    const seen: UploadFileProgress[] = [];
    const r = await s.upload(fileOf(bytes), { onProgress: (p) => seen.push(p) });
    expect(same(readFilm(r.cid, b.portal.stored).film, bytes)).toBe(true);
    expect(b.portal.requests.length - before).toBe(3 + 1);
    expect(seen[0]).toMatchObject({ uploadedPieces: 4, uploadedBytes: 4 * PIECE, totalPieces: 7 });
  });

  test("T5.8 the progress stays after success, so that a lost CID costs no second upload; forgetUpload removes all of it", async () => {
    const b = await browser();
    const first = await (await b.open()).upload(film);
    const sent = b.portal.requests.length;
    const states: string[] = [];
    const again = await (await b.open()).upload(film, { onProgress: (p) => states.push(p.state) });
    expect(b.portal.requests.length - sent).toBe(1); // only a new list
    expect(states).toContain("checking");
    expect(again.cid).not.toBe(first.cid);
    expect(same(readFilm(again.cid, b.portal.stored).film, bytes)).toBe(true);

    const deleted: string[] = [];
    b.store.before = (kind, key) => { if (kind === "delete") deleted.push(key); };
    const headers = [...b.store.map.keys()].filter((k) => !k.includes("/"));
    expect(headers).toHaveLength(1);
    const s = await b.open();
    await s.forget(film);
    expect(b.store.map.size).toBe(0);
    expect(deleted[0]).toBe(headers[0]); // the header first
    await s.forget(film); // twice is no error
    await s.upload(film);
    expect(new Set(b.portal.requests.map((q) => q.hash)).size).toBe(b.portal.requests.length); // all new, new key
  });

  test("T5.3 a changed file that looks the same: whichever piece changed, none of the old upload is used", async () => {
    await Promise.all([0, 1, 2, 3].map(async (piece) => {
      const b = await browser();
      await interrupted(b, film, 4);
      const old = new Set(b.portal.requests.map((r) => r.hash));
      const changed = bytes.slice();
      changed[piece * PIECE + 5] ^= 1;
      const r = await (await b.open()).upload(fileOf(changed));
      const read = readFilm(r.cid, b.portal.stored);
      expect([piece, same(read.film, changed)]).toEqual([piece, true]);
      expect(read.list.pieces.some((p: any) => old.has(p.hash))).toBe(false);
    }));
  });

  test("T5.2 a changed piece that was sent, but whose answer never came, is not sent again under the old key", async () => {
    const b = await browser();
    b.portal.onUpload = (r) => (r.n === 2 ? "stored-but-answer-lost" : undefined);
    const s = await b.open();
    const stop = new AbortController();
    await rejection(s.upload(film, { parallel: 1, signal: stop.signal, onProgress: (p) => { if (p.state === "waiting") stop.abort(); } }));
    expect(b.portal.requests).toHaveLength(3);
    const changed = bytes.slice();
    changed[2 * PIECE + 5] ^= 1;
    const r = await (await b.open()).upload(fileOf(changed));
    const read = readFilm(r.cid, b.portal.stored);
    expect(same(read.film, changed)).toBe(true);
    expectOneContentPerNumber(b.portal, 7);
    expect(read.list.pieces.some((p: any) => b.portal.requests.slice(0, 3).some((q) => q.hash === p.hash))).toBe(false);
  });

  test("T5.4 resume: false starts again with a new key and forgets the old progress", async () => {
    const b = await browser();
    await interrupted(b, film, 4);
    const before = b.portal.requests.length;
    const r = await (await b.open()).upload(film, { resume: false });
    expect(b.portal.requests.length - before).toBe(8);
    expect(same(readFilm(r.cid, b.portal.stored).film, bytes)).toBe(true);
    expect([...b.store.map.keys()].filter((k) => !k.includes("/"))).toHaveLength(1);
    expect(b.store.map.size).toBe(8);
  });

  test("T5.5 T5.6 another user of the same browser sees nothing, and no key lies open in the store", async () => {
    const b = await browser();
    await interrupted(b, film, 4);
    const other = await b.open({ identity: await newIdentity() });
    const before = b.portal.requests.length;
    await other.upload(film);
    expect(b.portal.requests.length - before).toBe(8);

    const read = readFilm((await (await b.open()).upload(film)).cid, b.portal.stored);
    const everything = Buffer.concat([...b.store.map].flatMap(([k, v]) => [Buffer.from(k, "latin1"), Buffer.from(v)]));
    expect(everything.includes(Buffer.from(read.list.key, "hex"))).toBe(false);
    expect(everything.toString("latin1")).not.toContain(read.list.key);
    expect(everything.toString("latin1")).not.toContain("film.mp4");
  });

  test("T5.9 a Blob without a date cannot be recognised: nothing is saved, the upload works", async () => {
    const b = await browser();
    const r = await (await b.open()).upload(new Blob([bytes as BlobPart]));
    expect(same(readFilm(r.cid, b.portal.stored).film, bytes)).toBe(true);
    expect(b.store.map.size).toBe(0);
    await (await b.open()).forget(new Blob([bytes as BlobPart])); // no error
  });

  test("a small file is one upload: nothing is saved", async () => {
    const b = await browser();
    await (await b.open()).upload(fileOf(pattern(1000)));
    expect([b.store.map.size, b.portal.requests.length]).toEqual([0, 1]);
  });

  test("T5.10 the same file twice at once: the second call is refused, the first finishes; then it may run again", async () => {
    const b = await browser();
    const s = await b.open();
    const first = s.upload(film);
    const e = await rejection(s.upload(fileOf(bytes)));
    expect(isS5EncryptedFileError(e) && e.reason).toBe("already-uploading");
    expect(await rejection(s.forget(film))).toMatchObject({ reason: "already-uploading" });
    expect(same(readFilm((await first).cid, b.portal.stored).film, bytes)).toBe(true);
    await s.upload(film);
  });

  test("T5.17 what is remembered is on the disk before a piece is sent, also if the power fails", async () => {
    const b = await browser();
    await (await b.open()).upload(film);
    expect(b.store.writes).toBeGreaterThan(14);
    expect(b.store.weak).toEqual([]);
  });

  test("T5.14 the portal of the saved progress is not configured any more: a new upload", async () => {
    const b = await browser();
    await interrupted(b, film, 4);
    const before = b.portal.requests.length;
    const r = await (await b.open({ host: uniqueHost() })).upload(film);
    expect(b.portal.requests.length - before).toBe(8);
    expect(same(readFilm(r.cid, b.portal.stored).film, bytes)).toBe(true);
  });

  test("T5.15 a store that cannot delete, or cannot write once only: no saved progress", async () => {
    for (const missing of ["delete", "putIfNewer"]) {
      const store: any = new Store();
      store[missing] = undefined;
      const b = await browser({ store });
      const r = await (await b.open()).upload(film);
      expect(store.map.size).toBe(0);
      expect(same(readFilm(r.cid, b.portal.stored).film, bytes)).toBe(true);
    }
  });
});

describe("an upload that cannot be continued says so", () => {
  const bytes = pattern(3 * PIECE);
  const film = fileOf(bytes, "secret-title.mp4");
  const warnings = async (work: () => Promise<unknown>) => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await work();
      return spy.mock.calls.map((c) => c.join(" "));
    } finally {
      spy.mockRestore();
    }
  };

  test("T8.12 a store of the app without delete or putIfNewer: one warning, naming what is missing and not the file", async () => {
    for (const missing of ["delete", "putIfNewer"]) {
      const store: any = new Store();
      store[missing] = undefined;
      const s = await (await browser({ store })).open();
      const said = await warnings(async () => { await s.upload(film); await s.upload(film); });
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/cannot be continued/);
      expect(said[0]).toMatch(/`delete` and `putIfNewer`/);
      expect(said[0]).not.toMatch(/secret-title/);
    }
  });

  test("T8.12 a record that cannot be written is said too", async () => {
    const b = await browser();
    b.store.before = () => { throw new Error("QuotaExceededError"); };
    const s = await b.open();
    expect(await warnings(() => s.upload(film))).toEqual([expect.stringMatching(/cannot be continued/)]);
  });

  test("T8.12 no warning where all is well, for a file in one piece, or for a plain Blob", async () => {
    const good = await (await browser()).open();
    const store: any = new Store();
    store.delete = undefined;
    const bad = await (await browser({ store })).open();
    expect(await warnings(async () => {
      await good.upload(film);
      await bad.upload(fileOf(pattern(1000)));
      await bad.upload(new Blob([bytes as BlobPart]));
    })).toEqual([]);
  });
});

describe("over the store browsers use (IndexedDB)", () => {
  test("T5.1 T5.12 going on after a restart, two tabs with different films, and forgetting", async () => {
    const { IDBStore } = await import("../../../src/kv/idb.js");
    const name = `auth-${Math.random()}`;
    const b = await browser({ store: await IDBStore.open(name) });
    const [bytes, other] = [pattern(5 * PIECE + 3), pattern(5 * PIECE + 3, 50)];
    await interrupted(b, fileOf(bytes), 3);
    const before = b.portal.requests.length;
    const r = await (await b.open()).upload(fileOf(bytes));
    expect(b.portal.requests.length - before).toBe(3 + 1);
    expect(same(readFilm(r.cid, b.portal.stored).film, bytes)).toBe(true);

    const tabs = await Promise.all([bytes, other].map(async (f) => {
      const tab = await b.open();
      (tab.api as any).authStore = await IDBStore.open(name); // a connection of its own, as in a tab
      return { f, cid: (await tab.upload(fileOf(f))).cid };
    }));
    for (const { f, cid } of tabs) expect(same(readFilm(cid, b.portal.stored).film, f)).toBe(true);
    expectOneContentPerNumber(b.portal, 6);
    await (await b.open()).forget(fileOf(bytes));
    const db = ((await IDBStore.open(name)) as any).db;
    const left = (await db.getAllKeys("kv")).map((k: number[]) => String.fromCharCode(...k));
    expect(left.filter((k: string) => k.startsWith("identity_local"))).toEqual([]);
  });
});

describe("claims", () => {
  const header = () => ({ key: new Uint8Array(32).fill(9), chunksPerPiece: 2 });
  const hash = (n: number) => new Uint8Array(32).fill(n);
  const progressOf = async (b: Awaited<ReturnType<typeof browser>>) =>
    new UploadProgress((await b.open()).api.localRecords!, "film", 12);

  test("the first content keeps the number, whoever asks and however often", async () => {
    const b = await browser();
    const [one, two] = [await progressOf(b), await progressOf(b)];
    const u1 = (await one.open(() => true, header))!, u2 = (await two.open(() => true, header))!;
    expect(u2.id).toBe(u1.id);
    expect(await one.claim(u1, 0, hash(1))).toBe("ours");
    expect(await two.claim(u2, 0, hash(2))).toBe("differs");
    expect(await two.claim(u2, 0, hash(2))).toBe("differs"); // asking did not change it
    expect(await two.claim(u2, 0, hash(1))).toBe("ours");
    await one.markStored(u1, 0, hash(1));
    expect(await two.claim(u2, 0, hash(1))).toBe("ours");
    expect([...(await two.open(() => true, header))!.stored.keys()]).toEqual([0]); // still marked as stored
  });

  test("an upload that was forgotten gives no more numbers, though its claims are gone", async () => {
    const b = await browser();
    const [one, two] = [await progressOf(b), await progressOf(b)];
    const u1 = (await one.open(() => true, header))!, u2 = (await two.open(() => true, header))!;
    expect(await one.claim(u1, 0, hash(1))).toBe("ours"); // sent under this key
    await (await progressOf(b)).forget();
    expect(await two.claim(u2, 0, hash(2))).toBe("gone");
    const u3 = (await two.open(() => true, header))!;
    expect(await two.claim(u2, 1, hash(2))).toBe("gone"); // also when another upload has taken the place
    await two.markStored(u2, 5, hash(2));
    await two.forget(u2);
    expect(await two.claim(u3, 1, hash(2))).toBe("ours"); // the new one is not touched
    await two.forget();
    expect(b.store.map.size).toBe(0);
  });

  test("a changed film whose upload crashes right after the claim: the old number stays with the old content", async () => {
    const [old, changed] = [pattern(4 * PIECE), pattern(4 * PIECE, 50)];
    for (const crashAt of [0, 1, 2]) {
      const b = await browser();
      await interrupted(b, fileOf(old), 1);
      const s = await b.open();
      let writes = 0;
      const never = new Promise<never>(() => {});
      let dead = false;
      const real = b.store;
      (s.api as any).authStore = {
        get: (k: any) => (dead ? never : real.get(k)),
        putIfNewer: async (...a: [any, any, any]) => {
          if (dead) return never;
          const r = await real.putIfNewer(...a);
          if (writes++ === crashAt) { dead = true; return never; }
          return r;
        },
        delete: (k: any) => (dead ? never : real.delete(k)),
      };
      void s.upload(fileOf(changed)).catch(() => {});
      while (!dead) await new Promise((r) => setTimeout(r, 2));
      const r = await (await b.open()).upload(fileOf(changed));
      expect(same(readFilm(r.cid, b.portal.stored).film, changed)).toBe(true);
      expectOneContentPerNumber(b.portal, 4);
    }
  });
});

describe("two tabs", () => {
  test("T5.12 the same film in two tabs: both finish, nothing is sent with two contents", async () => {
    const b = await browser();
    b.portal.delayMs = 5;
    const film = fileOf(pattern(6 * PIECE));
    const [r1, r2] = await Promise.all([(await b.open()).upload(film), (await b.open()).upload(film)]);
    for (const r of [r1, r2]) expect(same(readFilm(r.cid, b.portal.stored).film, pattern(6 * PIECE))).toBe(true);
  });

  test("the check itself: it sees every number, and two contents for one", async () => {
    const b = await browser();
    const s = await b.open();
    const film = pattern(3 * PIECE);
    const key = readFilm((await s.upload(new Blob([film as BlobPart]))).cid, b.portal.stored).list.key;
    expect([...numbersSent(b.portal, 6).keys()].filter((k) => k.startsWith(key)).sort()).toEqual([0, 1, 2].map((n) => `${key}/${n}`));
    expectOneContentPerNumber(b.portal, 6);
    const { encryptChunks, layoutOf } = await import("../../../src/fs/encrypted-file.js");
    const other = new Blob([pattern(3 * PIECE, 8) as BlobPart]);
    const bad = await encryptChunks(s.api.crypto, other, Buffer.from(key, "hex"), layoutOf(3 * PIECE), 2, 4);
    await s.api.uploadBlob(bad.blob);
    expect(numbersSent(b.portal, 6).get(`${key}/1`)!.size).toBe(2);
    expect(() => expectOneContentPerNumber(b.portal, 6)).toThrow();
  });

  test("T5.12 two different films that look the same, in two tabs: each gets its own film, no number has two contents", async () => {
    await Promise.all([0, 1, 2, 3, 4, 5].map(async (round) => {
      const b = await browser();
      b.portal.delayMs = round % 3;
      const a = pattern(6 * PIECE), c = pattern(6 * PIECE, 50);
      const results = await Promise.allSettled([(await b.open()).upload(fileOf(a)), (await b.open()).upload(fileOf(c))]);
      let finished = 0;
      results.forEach((r, i) => {
        if (r.status === "rejected") {
          expect(isS5EncryptedFileError(r.reason) && r.reason.reason).toBe("file-changed");
        } else {
          const read = readFilm(r.value.cid, b.portal.stored);
          expect(same(read.film, [a, c][i])).toBe(true);
          finished++;
        }
      });
      expect(finished).toBeGreaterThan(0);
      expectOneContentPerNumber(b.portal, 6);
    }));
  });

  test("one tab forgets the upload while the other is at it: the other starts again with a new key", async () => {
    const b = await browser();
    const bytes = pattern(6 * PIECE);
    const one = await b.open();
    let forgotten = false;
    const r = await one.upload(fileOf(bytes), {
      parallel: 1,
      onProgress: (p) => { if (p.uploadedPieces === 3 && !forgotten) { forgotten = true; void b.open().then((two) => two.forget(fileOf(bytes))); } },
    });
    const read = readFilm(r.cid, b.portal.stored);
    expect(same(read.film, bytes)).toBe(true);
    expectOneContentPerNumber(b.portal, 6);
  });
});

