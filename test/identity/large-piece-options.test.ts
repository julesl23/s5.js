/**
 * What the upload of large files needs from the portal layer (beta.59): nothing kept in memory, a
 * longer time limit, one request per attempt, no second hashing. Without the options, all is as before.
 */
import { describe, expect, test } from "vitest";
import { makeApi, rejection, scriptedFetch, uniqueHost, uploadOk, crypto, FAST_RETRY } from "./helpers/portal-harness.js";

const bytes = new TextEncoder().encode("one piece");
const blob = new Blob([bytes]);
const digest = await crypto.hashBlake3(bytes);
const withPrefix = () => new Uint8Array([0x1e, ...digest]);

async function apiWith(script: any, node?: any) {
  const host = uniqueHost();
  const s = scriptedFetch(script);
  return { api: await makeApi({ host, fetch: s.fetch, node }), requests: s.requests, host };
}

describe("uploadBlob options", () => {
  test("T3.1 cache: false keeps nothing; the default still does", async () => {
    const { api } = await apiWith([await uploadOk(bytes)]);
    const id = await api.uploadBlob(blob, { cache: false });
    expect([...id.hash]).toEqual([...withPrefix()]);
    expect((api as any).blobCache.size).toBe(0);
    await api.uploadBlob(blob);
    expect((api as any).blobCache.size).toBe(1);
  });

  test("T3.1 the blob itself is sent, complete", async () => {
    const sent: Uint8Array[] = [];
    const host = uniqueHost();
    const ok = await uploadOk(bytes);
    const api = await makeApi({
      host,
      fetch: async (_u, init) => {
        sent.push(new Uint8Array(await init.body.get("file").arrayBuffer()));
        return new Response((ok as any).body, { status: 200 });
      },
    });
    await api.uploadBlob(blob, { cache: false });
    await api.uploadBlob(blob);
    expect(sent).toEqual([bytes, bytes]);
  });

  test("T3.2 timeoutMs", async () => {
    const { api, requests } = await apiWith([{ hang: true }]);
    const t = Date.now();
    const err = await rejection(api.uploadBlob(blob, { timeoutMs: 120, maxAttempts: 1 }));
    expect(Date.now() - t).toBeLessThan(1500);
    expect(requests).toHaveLength(1);
    expect(err).toMatchObject({ code: "S5_PORTAL_ERROR", retryable: true, attempts: [{ outcome: "timeout" }] });
  });

  test("T3.3 maxAttempts: 1 sends one request; the default repeats a lost one", async () => {
    const one = await apiWith([{ throws: new TypeError("connection lost") }]);
    expect(await rejection(one.api.uploadBlob(blob, { maxAttempts: 1 }))).toMatchObject({ retryable: true, reason: "transient" });
    expect(one.requests).toHaveLength(1);
    const two = await apiWith([{ throws: new TypeError("connection lost") }, await uploadOk(bytes)]);
    await two.api.uploadBlob(blob);
    expect(two.requests).toHaveLength(2);
  });

  test("T3.4 a hash the caller has is not computed again, and a wrong one is noticed", async () => {
    let hashed = 0;
    const node = { crypto: Object.assign(Object.create(crypto), { hashBlake3Blob: (b: Blob) => { hashed++; return crypto.hashBlake3Blob(b); } }) };
    const { api } = await apiWith([await uploadOk(bytes)], node);
    await api.uploadBlob(blob, { hash: digest });
    expect(hashed).toBe(0);
    await api.uploadBlob(blob);
    expect(hashed).toBe(1);
    expect(await rejection(api.uploadBlob(blob, { hash: new Uint8Array(32) }))).toMatchObject({ reason: "integrity" });
  });
});

describe("downloadBlobAsBytes with cache: false", () => {
  const p2pFails = { downloadBlobAsBytes: async () => { throw new Error("Blob not found: timeout"); } };

  test("T3.5 a hit is not kept, and not taken from the cache", async () => {
    const body = { status: 200, body: "one piece" };
    const { api, requests } = await apiWith([body], p2pFails);
    expect(await api.downloadBlobAsBytes(withPrefix(), { cache: false })).toEqual(bytes);
    expect((api as any).blobCache.size).toBe(0);
    await api.downloadBlobAsBytes(withPrefix());
    expect((api as any).blobCache.size).toBe(1);
    await api.downloadBlobAsBytes(withPrefix(), { cache: false });
    expect(requests).toHaveLength(3);
  });

  test("T3.5 a miss is neither remembered nor believed", async () => {
    const { api, requests, host } = await apiWith([{ status: 404 }], p2pFails);
    expect(await rejection(api.downloadBlobAsBytes(withPrefix(), { cache: false }))).toMatchObject({ code: "S5_BLOB_UNAVAILABLE", cached: false });
    expect((api as any).blobMisses.size).toBe(0);
    await rejection(api.downloadBlobAsBytes(withPrefix()));
    expect((api as any).blobMisses.size).toBe(1);
    await rejection(api.downloadBlobAsBytes(withPrefix(), { cache: false }));
    expect(requests.filter((r) => r.url.includes(host))).toHaveLength(3);
    expect((api as any).blobMisses.size).toBe(1); // somebody else's memory is left alone
  });
});

describe("cool-downs with several requests at once", () => {
  const save = (api: any, text: string) => api.uploadBlob(new Blob([text]));

  /** Answers the n-th upload when the test says so. */
  function manual() {
    const waiting: Array<(step: "ok" | { status: number; headers?: any }) => void> = [];
    const fetch = async (_url: string, init: any) => {
      const content = new Uint8Array(await init.body.get("file").arrayBuffer());
      const step = await new Promise<any>((resolve, reject) => {
        waiting.push(resolve);
        init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
      if (step === "ok") return new Response(((await uploadOk(content)) as any).body, { status: 200 });
      return new Response("", step);
    };
    const until = async (n: number) => { while (waiting.length < n) await new Promise((r) => setTimeout(r, 1)); };
    return { fetch, waiting, until };
  }

  test("T3.7 a success does not end a cool-down that began while its request was running", async () => {
    for (const status of [503, 429]) {
      const m = manual();
      const api = await makeApi({ host: uniqueHost(), fetch: m.fetch });
      const older = save(api, "older");
      await m.until(1);
      const refused = rejection(save(api, "refused"));
      await m.until(2);
      m.waiting[1]({ status, headers: { "Retry-After": "120" } });
      expect(await refused).toMatchObject({ reason: "busy", retryAfterMs: 120000 });
      m.waiting[0]("ok");
      await older;
      const next: any = await rejection(save(api, "next"));
      expect(next).toMatchObject({ reason: "busy", attempts: [{ skipped: true }] });
      expect(next.retryAfterMs).toBeGreaterThan(110000);
      expect(m.waiting).toHaveLength(2);
    }
  });

  test("T3.7 a success of a request sent after the cool-down ends it, and its growth, as before", async () => {
    const { api } = await apiWith([{ status: 503 }, await uploadOk(bytes), { status: 503 }]);
    expect(await rejection(api.uploadBlob(blob))).toMatchObject({ retryAfterMs: FAST_RETRY.minCooldownMs });
    await new Promise((r) => setTimeout(r, FAST_RETRY.minCooldownMs + 20));
    await api.uploadBlob(blob);
    expect(await rejection(api.uploadBlob(blob))).toMatchObject({ retryAfterMs: FAST_RETRY.minCooldownMs }); // not doubled
  });

  test("T3.10 uploads that a portal refuses together are one incident; the next refusal is a second one", async () => {
    const m = manual();
    const min = 100;
    const api = await makeApi({ host: uniqueHost(), fetch: m.fetch, portalRetry: { ...FAST_RETRY, minCooldownMs: min, maxCooldownMs: 60000 } });
    const burst = ["a", "b", "c", "d", "e", "f"].map((x) => rejection(save(api, x)));
    await m.until(6);
    m.waiting.forEach((answer) => answer({ status: 503 }));
    for (const e of await Promise.all(burst)) expect(e).toMatchObject({ reason: "busy", retryAfterMs: min }); // not 200, 400, ...
    expect((await rejection(save(api, "refused"))).retryAfterMs).toBeLessThanOrEqual(min);
    await new Promise((r) => setTimeout(r, min + 20));
    const second = rejection(save(api, "second"));
    await m.until(7);
    m.waiting[6]({ status: 503 });
    expect(await second).toMatchObject({ retryAfterMs: 2 * min });
  });

  test("T3.10 a longer Retry-After counts, also in the same incident", async () => {
    const m = manual();
    const api = await makeApi({ host: uniqueHost(), fetch: m.fetch });
    const burst = ["a", "b"].map((x) => rejection(save(api, x)));
    await m.until(2);
    m.waiting[0]({ status: 503 });
    await burst[0];
    m.waiting[1]({ status: 503, headers: { "Retry-After": "90" } });
    await burst[1];
    expect((await rejection(save(api, "next"))).retryAfterMs).toBeGreaterThan(80000);
  });

  test("T3.8 three requests cancelled together count as one failure: the next save is sent", async () => {
    const m = manual();
    const api = await makeApi({ host: uniqueHost(), fetch: m.fetch });
    const stop = new AbortController();
    const all = ["a", "b", "c"].map((x) => rejection(api.uploadBlob(new Blob([x]), { signal: stop.signal })));
    await m.until(3);
    stop.abort(new Error("cancelled"));
    for (const e of await Promise.all(all)) expect(e.code).toBe("S5_ABORTED");
    const next = save(api, "next");
    await m.until(4);
    m.waiting[3]("ok");
    await next;
  });

  test("T3.8 cancelled one after the other they still count each (the portal goes on working on them)", async () => {
    const m = manual();
    const api = await makeApi({ host: uniqueHost(), fetch: m.fetch });
    for (const n of [1, 2]) {
      const stop = new AbortController();
      const one = rejection(api.uploadBlob(new Blob([String(n)]), { signal: stop.signal }));
      await m.until(n);
      stop.abort();
      await one;
    }
    expect(await rejection(save(api, "next"))).toMatchObject({ reason: "busy" });
  });
});

describe("downloads a busy portal refuses together", () => {
  test("T8.11 are one refusal: the pause does not grow with their number; the next one is a second", async () => {
    const min = 100;
    const waiting: Array<() => void> = [];
    const fetch = async () => {
      await new Promise<void>((r) => waiting.push(r));
      return new Response("", { status: 503 });
    };
    const node = { downloadBlobAsBytes: async () => { throw new Error("Blob not found: timeout"); } };
    const api = await makeApi({ host: uniqueHost(), fetch: fetch as any, node, portalRetry: { ...FAST_RETRY, minCooldownMs: min, maxCooldownMs: 60000 } });
    const read = () => rejection(api.downloadBlobAsBytes(withPrefix(), { cache: false }));
    const until = async (n: number) => { while (waiting.length < n) await new Promise((r) => setTimeout(r, 1)); };
    const burst = [1, 2, 3, 4, 5, 6].map(read);
    await until(6);
    waiting.forEach((answer) => answer());
    for (const e of await Promise.all(burst)) {
      expect(e.code).toBe("S5_BLOB_UNAVAILABLE");
      expect(e.retryAfterMs).toBeLessThanOrEqual(min); // not 200, 400, ...
    }
    await new Promise((r) => setTimeout(r, min + 20));
    const second = read();
    await until(7);
    waiting[6]();
    expect((await second).retryAfterMs).toBeGreaterThan(min);
  });
});

describe("one portal, time limits, timers", () => {
  test("T3.6 portal: only this host is asked; an unknown one is an error; the hosts can be listed", async () => {
    const [h1, h2] = [uniqueHost(), uniqueHost()];
    const s = scriptedFetch((r) => (r.url.includes(h2) ? { status: 502 } : { status: 200, body: "" }));
    const api = await makeApi({ hosts: [h1, h2], fetch: s.fetch });
    expect(api.uploadHosts()).toEqual([h1, h2]);
    expect(await rejection(api.uploadBlob(blob, { portal: h2, maxAttempts: 1 }))).toMatchObject({ portal: h2, status: 502 });
    expect(s.requests.map((r) => new URL(r.url).host)).toEqual([h2]);
    expect(String(await rejection(api.uploadBlob(blob, { portal: "other.example" })))).toMatch(/No portals available/);
    expect(s.requests).toHaveLength(1);
  });

  test("T3.5 timeoutMs of a download reaches the node and the portal", async () => {
    const seen: any[] = [];
    const node = { downloadBlobAsBytes: async (_h: any, o: any) => { seen.push(o); throw new Error("Blob not found: timeout"); } };
    const host = uniqueHost();
    const api = await makeApi({
      host,
      node,
      fetch: async (_u, init) => ({
        ok: true, status: 200, headers: new Headers(),
        arrayBuffer: () => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))),
      }),
    });
    const t = Date.now();
    const e = await rejection(api.downloadBlobAsBytes(withPrefix(), { cache: false, timeoutMs: 80 }));
    expect(Date.now() - t).toBeLessThan(1500);
    expect(seen[0]).toMatchObject({ bodyTimeoutMs: 80 });
    expect(e).toMatchObject({ code: "S5_BLOB_UNAVAILABLE", retryAfterMs: 0 });
    expect(e.attempts[1]).toMatchObject({ portal: host, outcome: "timeout" });
  });

  test("T8.10 headersTimeoutMs of a download reaches the node; without it the node keeps its own limit", async () => {
    const seen: any[] = [];
    const node = { downloadBlobAsBytes: async (_h: any, o: any) => { seen.push(o?.headersTimeoutMs); return bytes; } };
    const { api } = await apiWith([], node);
    await api.downloadBlobAsBytes(withPrefix(), { cache: false, headersTimeoutMs: 1234 });
    await api.downloadBlobAsBytes(withPrefix(), { cache: false, timeoutMs: 80 });
    await api.downloadBlobAsBytes(withPrefix(), { cache: false });
    expect(seen).toEqual([1234, undefined, undefined]);
  });

  test("T3.9 a cancelled sleep leaves no timer behind", async () => {
    const { abortableSleep } = await import("../../src/util/abort.js");
    const timers = () => (process as any).getActiveResourcesInfo().filter((x: string) => x === "Timeout").length;
    const before = timers();
    const stop = new AbortController();
    const slept = rejection(abortableSleep(60000, stop.signal, "write"));
    expect(timers()).toBe(before + 1);
    stop.abort();
    expect((await slept).code).toBe("S5_ABORTED");
    expect(timers()).toBe(before);
    await abortableSleep(5, undefined, "write");
  });
});
