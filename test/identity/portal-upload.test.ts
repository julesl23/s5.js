/**
 * Upload back-off, cool-down and the typed portal error (beta.57, D1).
 *
 * The 2026-10-02 overload: uploads retried three times per portal back to back on any error,
 * 503 included, then threw a generic "Failed to upload blob with 3 tries". Now:
 *  - 429/503 ("busy") → no further request to that portal in this call, and a cool-down that
 *    every later upload honours without contacting the portal;
 *  - network/408/5xx ("transient") → one retry after a jittered back-off; a second consecutive
 *    transient failure counts as busy (in a browser an overloaded portal's 503 usually arrives
 *    as a CORS-masked network error);
 *  - other 4xx ("rejected") and integrity mismatches → no retry;
 *  - the thrown error says which: `S5PortalError` with status, portal, reason, retryAfterMs.
 */
import { describe, expect, test } from "vitest";
import { isS5PortalError } from "../../src/identity/errors.js";
import { makeApi, rejection, scriptedFetch, sleep, uniqueHost, uploadOk, FAST_RETRY } from "./helpers/portal-harness.js";

const blobOf = (s: string) => new Blob([new TextEncoder().encode(s)]);
const bytesOf = (s: string) => new TextEncoder().encode(s);
const NO_ABSENCE_WORDING = /not found|does not exist|Path not found|same name/;

function expectPortalError(err: any, fields: Record<string, unknown>) {
  expect(isS5PortalError(err)).toBe(true);
  expect(err).toBeInstanceOf(Error);
  expect(err).toMatchObject(fields);
  expect(err.message).toMatch(/^Failed to upload blob/);
  expect(err.message).not.toMatch(NO_ABSENCE_WORDING);
}

describe("uploadBlob under portal load (D1)", () => {
  test("T1.1 a 503 is reported at once: one request, typed busy error with the status", async () => {
    const host = uniqueHost();
    const { fetch, requests } = scriptedFetch([{ status: 503, body: "overloaded" }]);
    const api = await makeApi({ host, fetch });

    const err = await rejection(api.uploadBlob(blobOf("a")));
    expect(requests).toHaveLength(1);
    expectPortalError(err, { status: 503, portal: host, reason: "busy", retryable: true, operation: "upload" });
  });

  test("T1.2 Retry-After is honoured: seconds and HTTP-date forms; garbage ignored; too long for an in-call wait ⇒ stop and report", async () => {
    const h1 = uniqueHost();
    const api1 = await makeApi({ host: h1, fetch: scriptedFetch([{ status: 503, headers: { "Retry-After": "7" } }]).fetch });
    expect((await rejection(api1.uploadBlob(blobOf("b")))).retryAfterMs).toBe(7000);

    const h2 = uniqueHost();
    const date = new Date(Date.now() + 20_000).toUTCString();
    const api2 = await makeApi({ host: h2, fetch: scriptedFetch([{ status: 429, headers: { "Retry-After": date } }]).fetch });
    const e2 = await rejection(api2.uploadBlob(blobOf("b")));
    expect(e2.retryAfterMs).toBeGreaterThan(15_000);
    expect(e2.retryAfterMs).toBeLessThanOrEqual(20_000);

    const h3 = uniqueHost();
    const api3 = await makeApi({ host: h3, fetch: scriptedFetch([{ status: 503, headers: { "Retry-After": "soon" } }]).fetch });
    const e3 = await rejection(api3.uploadBlob(blobOf("b")));
    expect(e3.retryAfterMs).toBe(FAST_RETRY.minCooldownMs); // adaptive default, not NaN

    // A transient failure asking for a wait longer than the in-call cap is not waited out.
    const h4 = uniqueHost();
    const s4 = scriptedFetch([{ status: 502, headers: { "Retry-After": "120" } }, { status: 200 }]);
    const api4 = await makeApi({ host: h4, fetch: s4.fetch });
    const e4 = await rejection(api4.uploadBlob(blobOf("b")));
    expect(s4.requests).toHaveLength(1);
    expect(e4.retryAfterMs).toBe(120_000);
  });

  test("T1.3 a transient 500 is retried once, after a jittered back-off with a floor (never back to back)", async () => {
    const host = uniqueHost();
    const bytes = bytesOf("c");
    const s = scriptedFetch([{ status: 500 }, await uploadOk(bytes)]);
    const api = await makeApi({ host, fetch: s.fetch });

    await expect(api.uploadBlob(new Blob([bytes]))).resolves.toBeDefined();
    expect(s.requests).toHaveLength(2);
    expect(s.requests[1].at - s.requests[0].at).toBeGreaterThanOrEqual(FAST_RETRY.baseDelayMs / 2);
  });

  test("T1.4 a rejected upload (413) is not retried and is not retryable", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ status: 413, body: "too large" }]);
    const api = await makeApi({ host, fetch: s.fetch });

    const err = await rejection(api.uploadBlob(blobOf("d")));
    expect(s.requests).toHaveLength(1);
    expectPortalError(err, { status: 413, reason: "rejected", retryable: false });
  });

  test("T1.5 cool-down: while a portal is busy, the next upload sends nothing and says it skipped", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ status: 503 }]);
    const api = await makeApi({ host, fetch: s.fetch });

    await rejection(api.uploadBlob(blobOf("e")));
    const second = await rejection(api.uploadBlob(blobOf("e")));
    expect(s.requests).toHaveLength(1);
    expectPortalError(second, { reason: "busy", retryable: true });
    expect(second.retryAfterMs).toBeGreaterThan(0);
    expect(second.attempts[0]).toMatchObject({ portal: host, skipped: true });
  });

  test("T1.6 two network errors in a row (a CORS-masked 503 in a browser) enter the cool-down", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ throws: new TypeError("Failed to fetch") }]);
    const api = await makeApi({ host, fetch: s.fetch });

    const first = await rejection(api.uploadBlob(blobOf("f")));
    expect(s.requests).toHaveLength(2); // one retry
    expectPortalError(first, { retryable: true });
    await rejection(api.uploadBlob(blobOf("f")));
    expect(s.requests).toHaveLength(2); // cooling down: nothing sent
  });

  test("T1.7 adaptive cool-down: doubles on repeat, resets on success; scoped per operation except 429", async () => {
    const { recordPortalBusy, portalCooldownRemaining } = await import("../../src/identity/portal-policy.js");
    const host = uniqueHost();
    const bytes = bytesOf("g");
    const s = scriptedFetch([{ status: 503 }, { status: 503 }, await uploadOk(bytes), { status: 503 }]);
    const api = await makeApi({ host, fetch: s.fetch });

    const e1 = await rejection(api.uploadBlob(new Blob([bytes])));
    expect(e1.retryAfterMs).toBe(FAST_RETRY.minCooldownMs);
    await sleep(e1.retryAfterMs + 20);
    const e2 = await rejection(api.uploadBlob(new Blob([bytes])));
    expect(e2.retryAfterMs).toBe(FAST_RETRY.minCooldownMs * 2);
    await sleep(e2.retryAfterMs + 20);
    await expect(api.uploadBlob(new Blob([bytes]))).resolves.toBeDefined(); // resets
    const e4 = await rejection(api.uploadBlob(new Blob([bytes])));
    expect(e4.retryAfterMs).toBe(FAST_RETRY.minCooldownMs);

    const other = uniqueHost();
    recordPortalBusy(other, "download", 503, undefined, FAST_RETRY);
    expect(portalCooldownRemaining(other, "upload")).toBe(0); // a slow download lookup must not block uploads
    recordPortalBusy(other, "download", 429, undefined, FAST_RETRY);
    expect(portalCooldownRemaining(other, "upload")).toBeGreaterThan(0); // a rate limit applies to the whole host
  });

  test("T1.8 an integrity mismatch is an Error (not a string), not retried", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([await uploadOk(bytesOf("something else"))]);
    const api = await makeApi({ host, fetch: s.fetch });

    const err = await rejection(api.uploadBlob(blobOf("h")));
    expect(s.requests).toHaveLength(1);
    expectPortalError(err, { reason: "integrity", retryable: false });
  });

  test("T1.6b with two portals, a busy first portal moves on to the second", async () => {
    const [a, b] = [uniqueHost(), uniqueHost()];
    const bytes = bytesOf("i");
    const ok = await uploadOk(bytes);
    const s = scriptedFetch((req) => (req.url.includes(a) ? { status: 503 } : ok));
    const api = await makeApi({ hosts: [a, b], fetch: s.fetch });

    await expect(api.uploadBlob(new Blob([bytes]))).resolves.toBeDefined();
    expect(s.requests.map((r) => new URL(r.url).host)).toEqual([a, b]);
  });
});

describe("T1.9 the typed upload error reaches FS callers unchanged (guard)", () => {
  test("fs.put rejects with the same S5PortalError instance the upload threw", async () => {
    const { FS5 } = await import("../../src/fs/fs5.js");
    const { RevisionCheckingMockAPI, MockIdentity } = await import("../fs/helpers/revision-mock.js");
    const { S5PortalError } = await import("../../src/identity/errors.js");
    const api = new RevisionCheckingMockAPI();
    const fs = new FS5(api as any, new MockIdentity() as any);
    await fs.ensureIdentityInitialized();
    const busy = new S5PortalError("Failed to upload blob: portal busy (HTTP 503); retry after 2s", {
      reason: "busy", operation: "upload", status: 503, retryAfterMs: 2000,
    });
    (api as any).uploadBlob = async () => { throw busy; };
    await expect(fs.put("home/x.txt", "x")).rejects.toBe(busy);
  });
});
