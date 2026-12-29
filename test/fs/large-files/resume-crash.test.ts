/**
 * Continuing an upload when the storage of the device fails, and after a crash at every possible
 * moment (beta.59). See resume.test.ts for the two things that must hold.
 */
import { describe, expect, test, vi } from "vitest";
import { rejection } from "../../identity/helpers/portal-harness.js";
import { browser, expectOneContentPerNumber, fileOf, interrupted, same } from "./browser.js";
import { pattern, readFilm } from "./reader.js";
import { PIECE } from "./portal.js";

vi.setConfig({ testTimeout: 60000 }); // much encryption, and the machine may be busy

describe("storage that fails, and crashes", () => {
  const bytes = pattern(4 * PIECE + 5); // 5 pieces
  const film = fileOf(bytes);
  const expected = async (b: Awaited<ReturnType<typeof browser>>, cid: string) => {
    const read = readFilm(cid, b.portal.stored);
    expect(same(read.film, bytes)).toBe(true);
    return read;
  };

  test("T5.7 every single write fails once: the upload works, or it ends with the storage's error before sending", async () => {
    const normal = await browser();
    await (await normal.open()).upload(film);
    const writes = normal.store.writes;
    expect(writes).toBeGreaterThan(10); // header, a claim and a mark per piece
    let ended = 0;
    await Promise.all(Array.from({ length: writes }, async (_, bad) => {
      const b = await browser();
      b.store.before = (_kind, _key, n) => { if (n === bad) throw new Error("QuotaExceededError"); };
      const r = await (await b.open()).upload(film).catch((e) => e);
      if (r instanceof Error) { ended++; expect(r.message).toBe("QuotaExceededError"); expect(b.portal.running).toBe(0); }
      b.store.before = undefined;
      await expected(b, (r instanceof Error ? await (await b.open()).upload(film) : r).cid);
    }));
    expect(ended).toBeLessThan(writes / 2);
  });

  test("T5.7 storage that never works: the upload goes on without it", async () => {
    const b = await browser();
    b.store.before = () => { throw new Error("no storage"); };
    await expected(b, (await (await b.open()).upload(film)).cid);
  });

  test("T5.16 storage that cannot be read: never starts from zero by itself, whichever read fails", async () => {
    const reads = async (b: Awaited<ReturnType<typeof browser>>, bad: number) => {
      const get = b.store.get.bind(b.store);
      let n = 0;
      b.store.get = async (key) => { if (n++ === bad) throw new Error("connection to the storage lost"); return get(key); };
      const r = await (await b.open()).upload(film).catch((e) => e);
      b.store.get = get;
      return { r, n };
    };
    const normal = await browser();
    await interrupted(normal, film, 3);
    const { n } = await reads(normal, -1);
    expect(n).toBeGreaterThan(6); // the header, five piece records, and the header again after every claim
    await Promise.all(Array.from({ length: n }, async (_, bad) => {
      const b = await browser();
      await interrupted(b, film, 3);
      const stored = b.portal.requests.map((q) => q.hash);
      expect(stored).toHaveLength(3);
      const { r } = await reads(b, bad);
      expect([bad, r.message]).toEqual([bad, "connection to the storage lost"]);
      await expected(b, (await (await b.open()).upload(film)).cid);
      expect([bad, b.portal.requests.filter((q) => stored.includes(q.hash)).length]).toEqual([bad, 3]); // not sent again
      expect(b.portal.keys.size).toBe(2); // one for the film, one for the list
    }));
  });

  test("T5.16 storage that can never be read: an error before anything is sent; resume: false goes on without it", async () => {
    const b = await browser();
    b.store.get = async () => { throw new Error("no storage"); };
    expect((await rejection((await b.open()).upload(film))).message).toBe("no storage");
    expect(b.portal.requests).toHaveLength(0);
    await expected(b, (await (await b.open()).upload(film, { resume: false })).cid);
  });

  test("T5.7 storage full after the first piece: ends with the error, keeps the progress, continues later", async () => {
    const b = await browser();
    // Full: no new record fits, a record that is there can still be changed.
    b.store.before = (_kind, key) => { if (!b.store.map.has(key) && b.portal.requests.length >= 2) throw new Error("full"); };
    expect((await rejection((await b.open()).upload(film, { parallel: 1 }))).message).toBe("full");
    expect(b.portal.requests).toHaveLength(2);
    b.store.before = undefined;
    await expected(b, (await (await b.open()).upload(film)).cid);
    expect(b.portal.requests).toHaveLength(6);
  });

  test("T5.13 a crash after every single storage write and every request: continuing gives the right film", async () => {
    const never = new Promise<never>(() => {});
    // A crash: from this moment on nothing of the first session reaches the store or the portal.
    const crashAt = async (what: "write" | "request", at: number, changed: boolean) => {
      const b = await browser();
      let dead = false;
      const s = await b.open();
      const real = b.portal.fetch;
      (s.api as any).httpClientCache = {
        FormData,
        fetch: async (u: string, i: any) => {
          if (dead) return never;
          const answer = await real(u, i);
          if (what === "request" && b.portal.requests.length > at) { dead = true; return never; }
          return answer;
        },
      };
      const store = b.store;
      const tab: any = { get: (k: any) => (dead ? never : store.get(k)), contains: (k: any) => store.contains(k) };
      for (const m of ["put", "delete", "putIfNewer"]) {
        tab[m] = async (...a: any[]) => {
          if (dead) return never;
          const r = await (store as any)[m](...a);
          if (what === "write" && store.writes > at) { dead = true; return never; }
          return r;
        };
      }
      (s.api as any).authStore = tab;
      const outcome = await Promise.race([
        s.upload(film, { parallel: 2 }).then(() => "finished"),
        (async () => { while (!dead) await new Promise((r) => setTimeout(r, 2)); await new Promise((r) => setTimeout(r, 20)); return "crashed"; })(),
      ]);
      const now = changed ? pattern(4 * PIECE + 5, 77) : bytes;
      const before = b.portal.requests.length;
      const r = await (await b.open()).upload(fileOf(now));
      const read = readFilm(r.cid, b.portal.stored);
      expect([what, at, changed, same(read.film, now)]).toEqual([what, at, changed, true]);
      expectOneContentPerNumber(b.portal, 5);
      return { outcome, sentAgain: b.portal.requests.length - before };
    };
    const cases = [
      ...Array.from({ length: 12 }, (_, i) => ["write", i] as const),
      ...Array.from({ length: 6 }, (_, i) => ["request", i] as const),
    ].flatMap(([what, at]) => [false, true].map((changed) => crashAt(what, at, changed)));
    const all = await Promise.all(cases);
    expect(all.filter((r) => r.outcome === "crashed").length).toBeGreaterThan(30);
    expect(Math.min(...all.map((r) => r.sentAgain))).toBeLessThan(3); // something was continued indeed
  }, 60000);
});
