/**
 * Remember misses, say what failed, and the portal's authoritative "not stored" signal
 * (beta.57, D3 + K18 + K25).
 *
 * A missing blob used to cost a 10 s P2P wait plus a portal lookup that holds the portal ~60 s,
 * on every read, because nothing remembered the miss; and the failure surfaced as the bare P2P
 * error. Now the identity API remembers a miss per 32-byte digest for a short TTL, reports every
 * source's outcome, and distinguishes:
 *  - `S5BlobNotFoundError` (retryable: false) — every configured portal asked answered the
 *    authoritative 404 (`X-S5-Blob-Status: not-found`); P2P is never authoritative;
 *  - `S5BlobUnavailableError` (retryable: true) — anything else (timeouts, 503, a 404 without the
 *    header, aborts).
 * Neither message contains "not found" / "does not exist" (downstream reads those as absence).
 */
import { describe, expect, test } from "vitest";
import {
  isS5BlobNotFoundError,
  isS5BlobUnavailableError,
} from "../../src/identity/errors.js";
import { crypto, makeApi, rejection, scriptedFetch, sleep, uniqueHost } from "./helpers/portal-harness.js";

const NO_ABSENCE_WORDING = /not found|does not exist|Path not found|same name/;
const NOT_STORED = { status: 404, body: '{"error":"blob-not-found"}', headers: { "X-S5-Blob-Status": "not-found" } };

async function hashOf(bytes: Uint8Array, prefix = 0x1e): Promise<Uint8Array> {
  return new Uint8Array([prefix, ...(await crypto.hashBlake3(bytes))]);
}

/** A node whose P2P download always fails (counted). */
function failingP2P(message = "Blob not found: timeout (hash: x)") {
  const calls: number[] = [];
  return {
    calls,
    node: {
      downloadBlobAsBytes: async () => {
        calls.push(Date.now());
        throw new Error(message);
      },
    },
  };
}

const MISS = { notFoundTtlMs: 300, unavailableTtlMs: 120 };

describe("blob misses are remembered and explained (D3)", () => {
  test("T3.1 a second read of a missing blob within the TTL sends nothing — no P2P query, no portal request", async () => {
    const host = uniqueHost();
    const p2p = failingP2P();
    const s = scriptedFetch([{ status: 404 }]); // a 404 without the header: not authoritative
    const api = await makeApi({ host, fetch: s.fetch, node: p2p.node, blobMissCache: MISS } as any);
    const h = await hashOf(new TextEncoder().encode("missing-1"));

    const first = await rejection(api.downloadBlobAsBytes(h));
    expect(isS5BlobUnavailableError(first)).toBe(true);
    expect(first.retryable).toBe(true);
    expect(first.cached).toBe(false);

    const second = await rejection(api.downloadBlobAsBytes(h));
    expect(isS5BlobUnavailableError(second)).toBe(true);
    expect(second.cached).toBe(true);
    expect(second.retryAfterMs).toBeGreaterThan(0);
    expect(p2p.calls).toHaveLength(1);
    expect(s.requests).toHaveLength(1);
  });

  test("T3.2 the miss expires: unavailable after its short TTL, authoritative not-found after the longer one", async () => {
    const host = uniqueHost();
    const p2p = failingP2P();
    const s = scriptedFetch((req) => (req.url.includes("/s5/blob/") && req.url.endsWith("-nf") ? NOT_STORED : NOT_STORED));
    const api = await makeApi({ host, fetch: s.fetch, node: p2p.node, blobMissCache: MISS } as any);
    const h = await hashOf(new TextEncoder().encode("missing-2"));

    const e = await rejection(api.downloadBlobAsBytes(h));
    expect(isS5BlobNotFoundError(e)).toBe(true);
    expect(e.retryable).toBe(false);
    await sleep(MISS.unavailableTtlMs + 40);
    expect((await rejection(api.downloadBlobAsBytes(h))).cached).toBe(true); // not-found lives longer
    await sleep(MISS.notFoundTtlMs);
    await rejection(api.downloadBlobAsBytes(h));
    expect(p2p.calls).toHaveLength(2); // asked again after expiry

    const host2 = uniqueHost();
    const p2 = failingP2P();
    const api2 = await makeApi({ host: host2, fetch: scriptedFetch([{ status: 404 }]).fetch, node: p2.node, blobMissCache: MISS } as any);
    const h2 = await hashOf(new TextEncoder().encode("missing-3"));
    await rejection(api2.downloadBlobAsBytes(h2));
    await sleep(MISS.unavailableTtlMs + 40);
    await rejection(api2.downloadBlobAsBytes(h2));
    expect(p2.calls).toHaveLength(2);
  });

  test("T3.3 our own upload clears the miss — whatever multihash prefix the reader uses", async () => {
    const host = uniqueHost();
    const bytes = new TextEncoder().encode("later-uploaded");
    const p2p = failingP2P();
    const ok = { status: 200, body: JSON.stringify({ cid: "" }) };
    const s = scriptedFetch((req) => (req.method === "POST" ? ok : { status: 404 }));
    const api = await makeApi({ host, fetch: s.fetch, node: p2p.node, blobMissCache: MISS } as any);
    // The upload's integrity check needs the real CID in the response.
    const { BlobIdentifier } = await import("../../src/identifier/blob.js");
    ok.body = JSON.stringify({ cid: new BlobIdentifier(await hashOf(bytes), bytes.length).toBase58() });

    await rejection(api.downloadBlobAsBytes(await hashOf(bytes, 0x1f))); // miss recorded under 0x1f
    await api.uploadBlob(new Blob([bytes])); // keyed 0x1e
    const got = await api.downloadBlobAsBytes(await hashOf(bytes, 0x1f));
    expect(new TextDecoder().decode(got)).toBe("later-uploaded");
  });

  test("T3.4 the error says what failed at every source, without absence wording", async () => {
    const host = uniqueHost();
    const p2p = failingP2P();
    const s = scriptedFetch([{ status: 503, headers: { "Retry-After": "4", "X-S5-Blob-Status": "unavailable" } }]);
    const api = await makeApi({ host, fetch: s.fetch, node: p2p.node, blobMissCache: MISS } as any);

    const err = await rejection(api.downloadBlobAsBytes(await hashOf(new TextEncoder().encode("busy-1"))));
    expect(isS5BlobUnavailableError(err)).toBe(true);
    expect(err.attempts).toEqual([
      expect.objectContaining({ portal: "p2p", outcome: "timeout" }),
      expect.objectContaining({ portal: host, status: 503, outcome: "busy" }),
    ]);
    expect(err.retryAfterMs).toBe(4000);
    expect(typeof err.cid).toBe("string");
    expect(err.message).not.toMatch(NO_ABSENCE_WORDING);
  });

  test("T3.7 the download fallback honours a cool-down (no request) and a 503 there does not block uploads", async () => {
    const { portalCooldownRemaining } = await import("../../src/identity/portal-policy.js");
    const host = uniqueHost();
    const p2p = failingP2P();
    const s = scriptedFetch([{ status: 503 }]);
    const api = await makeApi({ host, fetch: s.fetch, node: p2p.node, blobMissCache: MISS } as any);

    await rejection(api.downloadBlobAsBytes(await hashOf(new TextEncoder().encode("a"))));
    expect(portalCooldownRemaining(host, "download")).toBeGreaterThan(0);
    expect(portalCooldownRemaining(host, "upload")).toBe(0);

    const other = await rejection(api.downloadBlobAsBytes(await hashOf(new TextEncoder().encode("b"))));
    expect(s.requests).toHaveLength(1); // the second digest did not reach the cooling portal
    expect(other.attempts).toEqual(
      expect.arrayContaining([expect.objectContaining({ portal: host, skipped: true })])
    );
  });
});

describe("the portal's authoritative signal (K25)", () => {
  test("404 + X-S5-Blob-Status: not-found from every configured portal ⇒ S5BlobNotFoundError (not retryable)", async () => {
    const [a, b] = [uniqueHost(), uniqueHost()];
    const api = await makeApi({ hosts: [a, b], fetch: scriptedFetch([NOT_STORED]).fetch, node: failingP2P().node, blobMissCache: MISS } as any);
    const err = await rejection(api.downloadBlobAsBytes(await hashOf(new TextEncoder().encode("nf"))));
    expect(isS5BlobNotFoundError(err)).toBe(true);
    expect(err.retryable).toBe(false);
    expect(err.message).not.toMatch(NO_ABSENCE_WORDING);
  });

  test("one portal not-found, another timing out ⇒ unavailable (not every source was authoritative)", async () => {
    const [a, b] = [uniqueHost(), uniqueHost()];
    const s = scriptedFetch((req) => (req.url.includes(a) ? NOT_STORED : { throws: new TypeError("network") }));
    const api = await makeApi({ hosts: [a, b], fetch: s.fetch, node: failingP2P().node, blobMissCache: MISS } as any);
    const err = await rejection(api.downloadBlobAsBytes(await hashOf(new TextEncoder().encode("mixed"))));
    expect(isS5BlobUnavailableError(err)).toBe(true);
  });

  test("a 404 without the header is unavailable, never not-found", async () => {
    const host = uniqueHost();
    const api = await makeApi({ host, fetch: scriptedFetch([{ status: 404, body: '{"error":"blob-not-found"}' }]).fetch, node: failingP2P().node, blobMissCache: MISS } as any);
    expect(isS5BlobUnavailableError(await rejection(api.downloadBlobAsBytes(await hashOf(new TextEncoder().encode("nohdr")))))).toBe(true);
  });

  test("a 2xx (after the CDN redirect) with the right bytes is a success and clears nothing it should not", async () => {
    const host = uniqueHost();
    const bytes = new TextEncoder().encode("on-the-cdn");
    const s = scriptedFetch([{ status: 200, body: "on-the-cdn" }]);
    const api = await makeApi({ host, fetch: s.fetch, node: failingP2P().node, blobMissCache: MISS } as any);
    expect(new TextDecoder().decode(await api.downloadBlobAsBytes(await hashOf(bytes)))).toBe("on-the-cdn");
  });
});
