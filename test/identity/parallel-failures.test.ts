/**
 * Uploads that get no answer (beta.64, D4 and D5): the error says why, and several that fail at the same
 * moment are one failure of the portal, not several in a row. Found on host2: two connections dropped
 * together, and neither file was tried again.
 */
import { describe, expect, test } from "vitest";
import { portalCooldownRemaining } from "../../src/identity/portal-policy.js";
import { FAST_RETRY, makeApi, rejection, scriptedFetch, sleep, uniqueHost, uploadOk } from "./helpers/portal-harness.js";

const dropped = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
const blob = (s: string) => new Blob([s]);

/** The first `failing` requests get no answer, after 30 ms; the others succeed. */
async function portal(failing: number, delay = 30) {
  let n = 0; const sent: number[] = [];
  const fetch = async (_url: string, init: any) => {
    const mine = n++; sent.push(Date.now());
    const bytes = new Uint8Array(await ((init.body as FormData).get("file") as File).arrayBuffer());
    await sleep(delay);
    if (mine < failing) throw dropped();
    const ok: any = await uploadOk(bytes);
    return new Response(ok.body, { status: ok.status });
  };
  return { fetch, sent };
}

describe("uploads that fail together", () => {
  test("PF1 five at once lose their connection once: all are tried again and arrive", async () => {
    const host = uniqueHost(); const p = await portal(5);
    const api = await makeApi({ host, fetch: p.fetch });
    const all = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => api.uploadBlob(blob("file " + i))));
    expect(all.map((r) => r.status)).toEqual(Array(5).fill("fulfilled"));
    expect(p.sent).toHaveLength(10);
  });

  test("PF2 if the second try fails too, the portal is taken for busy, and nobody tries a third time", async () => {
    const host = uniqueHost(); const p = await portal(1000);
    const api = await makeApi({ host, fetch: p.fetch, portalRetry: { maxAttemptsPerPortal: 5 } });
    const errors = await Promise.all([1, 2, 3, 4].map((i) => rejection(api.uploadBlob(blob("f" + i)))));
    expect(errors.map((e) => e.reason)).toEqual(Array(4).fill("busy"));
    const sent = p.sent.length;
    expect(sent).toBeLessThanOrEqual(8);
    expect(portalCooldownRemaining(host, "upload")).toBeGreaterThan(0);
    const e = await rejection(api.uploadBlob(blob("later")));
    expect(e.message).toMatch(/every portal is cooling down/);
    expect(p.sent).toHaveLength(sent);
  });

  test("PF3 one after the other, the second failure still means busy", async () => {
    const host = uniqueHost(); const p = await portal(1000, 0);
    const api = await makeApi({ host, fetch: p.fetch, portalRetry: { maxAttemptsPerPortal: 1 } });
    expect((await rejection(api.uploadBlob(blob("a")))).reason).toBe("transient");
    expect((await rejection(api.uploadBlob(blob("b")))).reason).toBe("busy");
  });

  test("PF4 a failure of a request sent earlier stops too while the portal is cooling down", async () => {
    const host = uniqueHost(); let n = 0;
    const fetch = async () => { const mine = n++; await sleep(mine === 0 ? 120 : 10); throw dropped(); };
    const api = await makeApi({ host, fetch, portalRetry: { ...FAST_RETRY, minCooldownMs: 2000, maxCooldownMs: 2000, maxAttemptsPerPortal: 1 } });
    const long = rejection(api.uploadBlob(blob("long")));
    await sleep(15);
    await rejection(api.uploadBlob(blob("a"))); await rejection(api.uploadBlob(blob("b")));
    expect((await long).reason).toBe("busy");
    expect(n).toBe(3);
  });
});

describe("a portal in trouble is left alone", () => {
  test("PF5 twenty uploads fail together: after the first failed retry no other retry is sent", async () => {
    const host = uniqueHost(); const p = await portal(1000, 5); let n = 0;
    const api = await makeApi({ host, fetch: p.fetch, portalRetry: { baseDelayMs: 400, minCooldownMs: 3000, maxCooldownMs: 3000, random: () => (n++ % 20) / 20 } });
    const errors = await Promise.all(Array.from({ length: 20 }, (_, i) => rejection(api.uploadBlob(blob("f" + i)))));
    expect(errors.every((e) => e.reason === "busy" && e.retryAfterMs > 0)).toBe(true);
    expect(p.sent.length).toBeLessThanOrEqual(23); // 20 and the few that were under way with the first retry
  });

  test("PF6 an upload that fails while a `Retry-After` runs is not sent again", async () => {
    const host = uniqueHost(); let n = 0;
    const fetch = async () => { if (n++ === 0) { await sleep(60); throw dropped(); } return new Response("", { status: 503, headers: { "Retry-After": "60" } }); };
    const api = await makeApi({ host, fetch });
    const first = rejection(api.uploadBlob(blob("first"))); await sleep(10);
    await rejection(api.uploadBlob(blob("second")));
    expect((await first).reason).toBe("busy");
    expect((await first).retryAfterMs).toBeGreaterThan(50000);
    expect(n).toBe(2);
  });
});

describe("the reason of a failed upload", () => {
  test("PC1 the code of the network error is in `attempts`; the message is the one of before", async () => {
    const host = uniqueHost(); const p = await portal(1000, 0);
    const api = await makeApi({ host, fetch: p.fetch });
    const e = await rejection(api.uploadBlob(blob("x")));
    expect(e.attempts).toEqual([
      { portal: host, status: undefined, outcome: "transient", cause: "ECONNRESET" },
      { portal: host, status: undefined, outcome: "transient", cause: "ECONNRESET" },
    ]);
    expect(e.message).toMatch(/^Failed to upload blob: portal busy; retry after \d+s$/);
  });

  test("PC2 without a code it is the error's text, cut to 200 characters; an HTTP answer has none", async () => {
    const host = uniqueHost();
    const api = await makeApi({ host, fetch: scriptedFetch([{ throws: new TypeError("Failed to fetch " + "y".repeat(500)) }, { status: 400 }]).fetch });
    const e = await rejection(api.uploadBlob(blob("x")));
    expect(e.attempts[0].cause).toMatch(/^Failed to fetch y+$/);
    expect(e.attempts[0].cause).toHaveLength(200);
    expect(e.attempts[1]).toEqual({ portal: host, status: 400, outcome: "rejected" });
  });

  test("PC3 whatever is thrown, the upload fails in the usual way", async () => {
    for (const thrown of [undefined, null, "text", 7, { code: 5 }, Object.create(null)]) {
      const api = await makeApi({ host: uniqueHost(), fetch: scriptedFetch([{ throws: thrown }]).fetch });
      expect((await rejection(api.uploadBlob(blob("x")))).reason).toBe("busy");
    }
  });
});
