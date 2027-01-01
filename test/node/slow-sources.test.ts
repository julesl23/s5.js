/**
 * A source that is slow to begin its answer is not dropped (beta.64, D1): the next one is asked as well,
 * and whoever begins first is taken.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { S5Node } from "../../src/node/node.js";
import { base64UrlNoPaddingEncode } from "../../src/util/base64.js";
import { portalCooldownRemaining } from "../../src/identity/portal-policy.js";
import { isS5AbortError, isS5BlobNotFoundError } from "../../src/identity/errors.js";
import { crypto, makeApi, rejection, sleep, uniqueHost } from "../identity/helpers/portal-harness.js";

let original: typeof globalThis.fetch;
beforeEach(() => { original = globalThis.fetch; });
afterEach(() => { globalThis.fetch = original; });

const text = (s: string) => new TextEncoder().encode(s);
interface Seen { url: string; at: number; aborted: () => boolean }
/** Answers after `firstMs`, the content `bodyMs` later; ends when it is aborted. */
function source(plan: (url: string) => { firstMs?: number; bodyMs?: number; status?: number; body?: Uint8Array; headers?: Record<string, string> }) {
  const seen: Seen[] = [];
  const fetch = (async (url: string, init: any = {}) => {
    const { firstMs = 0, bodyMs = 0, status = 200, body, headers } = plan(String(url));
    seen.push({ url: String(url), at: Date.now(), aborted: () => init.signal?.aborted === true });
    const wait = (ms: number) => new Promise<void>((ok, no) => {
      const t = setTimeout(ok, Math.min(ms, 60000));
      const end = () => { clearTimeout(t); no(init.signal.reason); };
      if (init.signal?.aborted) end(); else init.signal?.addEventListener("abort", end, { once: true });
    });
    await wait(firstMs);
    return { ok: status < 300, status, headers: new Headers(headers), arrayBuffer: async () => { await wait(bodyMs); return body!.slice().buffer; } };
  }) as any;
  return { fetch, seen };
}
async function setup(content: Uint8Array, urls: string[]) {
  const digest = await crypto.hashBlake3(content);
  const hash = new Uint8Array([0x1f, ...digest]);
  const key = base64UrlNoPaddingEncode(hash);
  const node = new S5Node(crypto);
  const locations = new Map([[key, urls.map((u) => ({ parts: [u] }))]]);
  (node as any).p2p = { isConnectedToNetwork: true, sendHashRequest: () => {}, blobLocations: locations };
  return { node, hash, locations, key };
}
const NEVER = 60000;
const SLOW = 150; // stands for the 3 s

describe("a node alone", () => {
  test("SS1 a slow answer is used, although it came after the time limit for the first byte", async () => {
    const content = text("late but right");
    const { node, hash } = await setup(content, ["https://slow.example/1"]);
    const s = source(() => ({ firstMs: 500, body: content }));
    globalThis.fetch = s.fetch;
    expect(await node.downloadBlobAsBytes(hash, { headersTimeoutMs: SLOW, exhaustedGraceMs: 50 })).toEqual(content);
    expect(s.seen).toHaveLength(1); // not asked again
  });

  test("SS2 the next address is asked when the first is slow; the first to begin is taken, the other request is ended", async () => {
    const content = text("two addresses");
    const { node, hash } = await setup(content, ["https://a.example/1", "https://b.example/1"]);
    const s = source((u) => ({ firstMs: u.includes("//a.") ? 700 : 20, bodyMs: 50, body: content }));
    globalThis.fetch = s.fetch;
    const started = Date.now();
    expect(await node.downloadBlobAsBytes(hash, { headersTimeoutMs: SLOW })).toEqual(content);
    expect(Date.now() - started).toBeLessThan(600);
    expect(s.seen.map((r) => r.url)).toEqual(["https://a.example/1", "https://b.example/1"]);
    expect(s.seen[0].aborted()).toBe(true);
  });

  test("SS2b the other request is ended when an answer begins, not when it is complete", async () => {
    const content = text("large, in reality");
    const { node, hash } = await setup(content, ["https://a.example/1", "https://b.example/1"]);
    const s = source((u) => ({ firstMs: u.includes("//a.") ? NEVER : 20, bodyMs: 300, body: content }));
    globalThis.fetch = s.fetch;
    const p = node.downloadBlobAsBytes(hash, { headersTimeoutMs: SLOW });
    await sleep(SLOW + 150);
    expect(s.seen.map((r) => r.aborted())).toEqual([true, false]);
    expect(await p).toEqual(content);
  });

  test("SS3 the slow first one wins if the second does not answer", async () => {
    const content = text("patience");
    const { node, hash } = await setup(content, ["https://a.example/1", "https://dead.example/1"]);
    globalThis.fetch = source((u) => ({ firstMs: u.includes("//a.") ? 400 : NEVER, body: content })).fetch;
    expect(await node.downloadBlobAsBytes(hash, { headersTimeoutMs: SLOW })).toEqual(content);
  });

  test("SS3b an address that begins late does not stop the next one: who is complete first wins", async () => {
    const content = text("the second has it");
    const { node, hash } = await setup(content, ["https://a.example/1", "https://b.example/1"]);
    const s = source((u) => (u.includes("//a.") ? { firstMs: 200, bodyMs: NEVER, body: content } : { firstMs: 120, body: content }));
    globalThis.fetch = s.fetch;
    const started = Date.now();
    expect(await node.downloadBlobAsBytes(hash, { headersTimeoutMs: SLOW })).toEqual(content);
    expect(Date.now() - started).toBeLessThan(600);
  });

  test("SS3c a content that has begun is not cut off by the budget", async () => {
    const content = text("takes its time");
    const { node, hash } = await setup(content, ["https://a.example/1"]);
    globalThis.fetch = source(() => ({ firstMs: 300, bodyMs: 700, body: content })).fetch;
    expect(await node.downloadBlobAsBytes(hash, { timeoutMs: 500, headersTimeoutMs: SLOW })).toEqual(content);
  });

  test("SS3d a quick address with a wrong content does not cost the slow, honest one: it is asked again", async () => {
    const content = text("honest");
    const { node, hash } = await setup(content, ["https://honest.example/1", "https://liar.example/1"]);
    const s = source((u) => (u.includes("honest") ? { firstMs: 350, body: content } : { firstMs: 10, body: text("lie") }));
    globalThis.fetch = s.fetch;
    expect(await node.downloadBlobAsBytes(hash, { headersTimeoutMs: SLOW, exhaustedGraceMs: 50 })).toEqual(content);
    expect(s.seen.filter((r) => r.url.includes("liar"))).toHaveLength(1);
  });

  test("SS3e addresses with a wrong content do not use up the time of one that was never asked", async () => {
    const content = text("the fifth has it");
    const { node, hash } = await setup(content, ["https://dead.example/1", "https://w1.example/1", "https://w2.example/1", "https://w3.example/1", "https://good.example/1"]);
    const s = source((u) => (u.includes("dead") ? { firstMs: NEVER } : { firstMs: 10, body: u.includes("good") ? content : text("a web page") }));
    globalThis.fetch = s.fetch;
    const started = Date.now();
    expect(await node.downloadBlobAsBytes(hash, { timeoutMs: 500, headersTimeoutMs: SLOW })).toEqual(content);
    expect(Date.now() - started).toBeLessThan(450);
  });

  test("SS4 addresses that never answer end with the budget, and no request is left open", async () => {
    const { node, hash } = await setup(text("x"), ["https://a.example/1", "https://b.example/1"]);
    const s = source(() => ({ firstMs: NEVER }));
    globalThis.fetch = s.fetch;
    const started = Date.now();
    await expect(node.downloadBlobAsBytes(hash, { timeoutMs: 600, headersTimeoutMs: SLOW })).rejects.toThrow(/Blob not found: .*timeout/);
    expect(Date.now() - started).toBeLessThan(1200);
    expect(s.seen.every((r) => r.aborted())).toBe(true);
  });

  test("SS5 a wrong content does not count, and a slow address that answers with it is not asked twice", async () => {
    const { node, hash } = await setup(text("right"), ["https://liar.example/1"]);
    const s = source(() => ({ firstMs: 300, body: text("wrong") }));
    globalThis.fetch = s.fetch;
    await expect(node.downloadBlobAsBytes(hash, { timeoutMs: 1500, headersTimeoutMs: SLOW, exhaustedGraceMs: 50 })).rejects.toThrow(/Blob not found/);
    expect(s.seen).toHaveLength(1);
  });

  test("SS6 cancelled by the caller: every request is ended, also the slow ones", async () => {
    const { node, hash } = await setup(text("x"), ["https://a.example/1", "https://b.example/1"]);
    const s = source(() => ({ firstMs: NEVER }));
    globalThis.fetch = s.fetch;
    const stop = new AbortController();
    const p = rejection(node.downloadBlobAsBytes(hash, { headersTimeoutMs: SLOW, signal: stop.signal }));
    await sleep(SLOW + 80);
    stop.abort(new Error("enough"));
    expect(isS5AbortError(await p)).toBe(true);
    await sleep(5);
    expect(s.seen).toHaveLength(2);
    expect(s.seen.every((r) => r.aborted())).toBe(true);
  });

  test("SS7 with `cache: false` (pieces of large files) a slow request is dropped as before", async () => {
    const content = text("piece");
    const { node, hash } = await setup(content, ["https://slow.example/1"]);
    const s = source(() => ({ firstMs: 500, body: content }));
    globalThis.fetch = s.fetch;
    await expect(node.downloadBlobAsBytes(hash, { cache: false, headersTimeoutMs: SLOW, exhaustedGraceMs: 50 })).rejects.toThrow(/headers timeout/);
    expect(s.seen[0].aborted()).toBe(true);
  });
});

describe("with a portal", () => {
  async function both(content: Uint8Array, urls: string[], peer: Parameters<typeof source>[0], portal: Parameters<typeof source>[0]) {
    const host = uniqueHost();
    const { node, hash, locations, key } = await setup(content, urls);
    const a = source(peer), b = source(portal);
    globalThis.fetch = a.fetch;
    const inner = node.downloadBlobAsBytes.bind(node);
    const api = await makeApi({ host, fetch: b.fetch, portalRetry: { minCooldownMs: 5000, maxCooldownMs: 5000 }, node: {
      downloadBlobAsBytes: (h: Uint8Array, o: any) => inner(h, { ...o, headersTimeoutMs: o.headersTimeoutMs ?? SLOW }),
    } });
    return { api, hash, host, peer: a.seen, portal: b.seen, locations, key };
  }

  test("SP1 the portal is asked as soon as the only address is slow, without the second of waiting", async () => {
    const content = text("from the portal");
    const t = await both(content, ["https://dl.example/1"], () => ({ firstMs: NEVER }), () => ({ firstMs: 20, body: content }));
    const started = Date.now();
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
    expect(Date.now() - started).toBeLessThan(SLOW + 350);
    await sleep(5);
    expect(t.peer[0].aborted()).toBe(true);
  });

  test("SP1b the address is no longer asked once the portal begins to answer", async () => {
    const content = text("large, in reality");
    const t = await both(content, ["https://dl.example/1"], () => ({ firstMs: NEVER }), () => ({ firstMs: 20, bodyMs: 300, body: content }));
    const p = t.api.downloadBlobAsBytes(t.hash);
    await sleep(SLOW + 150);
    expect(t.peer[0].aborted()).toBe(true);
    expect(t.portal[0].aborted()).toBe(false);
    expect(await p).toEqual(content);
  });

  test("SP2 the slow address answers before the portal does: it is taken, and the portal is not blamed", async () => {
    const content = text("the first request after all");
    const t = await both(content, ["https://dl.example/1"], () => ({ firstMs: 300, body: content }), () => ({ firstMs: NEVER }));
    for (let i = 0; i < 3; i++) expect(await t.api.downloadBlobAsBytes(t.hash, { bypassCache: true })).toEqual(content);
    expect(t.portal).toHaveLength(3);
    await sleep(5);
    expect(t.portal.every((r) => r.aborted())).toBe(true);
    expect(portalCooldownRemaining(t.host, "download")).toBe(0);
  });

  test("SP3 an address that fails outright: the portal is asked at once", async () => {
    const content = text("gone there, here still");
    const t = await both(content, ["https://dl.example/1"], () => ({ status: 404 }), () => ({ body: content }));
    const started = Date.now();
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
    expect(Date.now() - started).toBeLessThan(400);
  });

  test("SP4 the address that began first fails in its content: the portal was not stopped by it", async () => {
    const content = text("second start");
    const t = await both(content, ["https://dl.example/1"], () => ({ firstMs: 250, bodyMs: 100, body: text("rubbish") }), () => ({ firstMs: 300, body: content }));
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
    expect(t.portal).toHaveLength(1);
  });

  test("SP4b the address begins late and then hangs: the portal delivers", async () => {
    const content = text("not held up");
    const t = await both(content, ["https://dl.example/1"], () => ({ firstMs: 200, bodyMs: NEVER, body: content }), () => ({ firstMs: 200, body: content }));
    const started = Date.now();
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
    expect(Date.now() - started).toBeLessThan(700);
  });

  test("SP4c the portal begins and its content is broken: the addresses are asked anew", async () => {
    const content = text("back to the address");
    const t = await both(content, ["https://dl.example/1"], () => ({ firstMs: 350, body: content }), () => ({ firstMs: 10, body: text("broken") }));
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
    expect(t.peer).toHaveLength(2);
    expect(t.portal).toHaveLength(1);
  });

  test("SP5 the portal is busy: the slow address still has its time", async () => {
    const content = text("only there");
    const t = await both(content, ["https://dl.example/1"], () => ({ firstMs: 1600, body: content }), () => ({ status: 503 }));
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
  });

  test("SP6 the portal says 'not stored': an address that stays silent gets one second more, not the whole budget", async () => {
    const t = await both(text("nowhere"), ["https://dl.example/1"], () => ({ firstMs: NEVER }), () => ({ status: 404, headers: { "X-S5-Blob-Status": "not-found" } }));
    const started = Date.now();
    const e = await rejection(t.api.downloadBlobAsBytes(t.hash));
    expect(isS5BlobNotFoundError(e)).toBe(true);
    expect(Date.now() - started).toBeLessThan(SLOW + 1600);
    expect(e.attempts[0]).toMatchObject({ portal: "p2p", outcome: "timeout" });
  });

  test("SP4d an address that began in time goes on when a portal begins: the portal may be slow all the way", async () => {
    const content = text("nearly there");
    const t = await both(content, ["https://gone.example/1"], (u) => (u.includes("gone") ? { status: 404 } : { firstMs: 50, bodyMs: 400, body: content }), () => ({ firstMs: 250, bodyMs: NEVER, body: content }));
    setTimeout(() => t.locations.get(t.key)!.push({ parts: ["https://good.example/1"] }), 100);
    const started = Date.now();
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("SP4e an address with a wrong content does not keep the portal waiting for the dead one", async () => {
    const content = text("at the portal");
    const t = await both(content, ["https://dead.example/1", "https://wrong.example/1"], (u) => (u.includes("dead") ? { firstMs: NEVER } : { firstMs: 10, body: text("a web page") }), () => ({ firstMs: 10, body: content }));
    const started = Date.now();
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
    expect(Date.now() - started).toBeLessThan(SLOW + 140);
  });

  test("SP4g the portal breaks off early, and a peer names an address much later: it is still found", async () => {
    const content = text("late, but in time");
    const t = await both(content, [], () => ({ firstMs: 50, body: content }), () => ({ firstMs: 10, body: text("broken") }));
    setTimeout(() => t.locations.get(t.key)!.push({ parts: ["https://late.example/1"] }), 6000);
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
  }, 15000);

  test("SP4f the portal breaks off and the address is dead: both searches together take ten seconds", async () => {
    const t = await both(text("nowhere"), ["https://dead.example/1"], () => ({ firstMs: NEVER }), () => ({ firstMs: 10, body: text("broken") }));
    const started = Date.now();
    await rejection(t.api.downloadBlobAsBytes(t.hash));
    expect(Date.now() - started).toBeLessThan(10700);
  }, 15000);

  const NOT_STORED = () => ({ status: 404, headers: { "X-S5-Blob-Status": "not-found" } });
  test("SP6b no portal has it, but a peer names a good address a moment later: that one has its full time", async () => {
    // Reported as "not stored" this would be believed by `repairDirectory`, which then empties the folder.
    const content = text("a healthy folder");
    const t = await both(content, ["https://gone.example/1"], (u) => (u.includes("gone") ? { status: 404 } : { firstMs: 1000, body: content }), NOT_STORED);
    setTimeout(() => t.locations.get(t.key)!.push({ parts: ["https://good.example/1"] }), 300);
    expect(await t.api.downloadBlobAsBytes(t.hash, { headersTimeoutMs: 3000 })).toEqual(content);
  });

  test("SP6c no portal has it, and no address is known yet: the search goes on as long as before", async () => {
    const content = text("known after a while");
    const t = await both(content, [], () => ({ firstMs: 50, body: content }), NOT_STORED);
    setTimeout(() => t.locations.get(t.key)!.push({ parts: ["https://late.example/1"] }), 1800);
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
  });

  test("SP6d no portal has it, and a slow address is sending it: it is not cut off", async () => {
    const content = text("on its way");
    const t = await both(content, ["https://dl.example/1"], () => ({ firstMs: 400, bodyMs: 1300, body: content }), NOT_STORED);
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
  });

  test("SP7 no address known after the time limit: the portal is asked, and the search goes on", async () => {
    const content = text("nobody has told us where");
    const t = await both(content, [], () => ({ body: content }), () => ({ firstMs: 20, body: content }));
    const started = Date.now();
    expect(await t.api.downloadBlobAsBytes(t.hash)).toEqual(content);
    expect(Date.now() - started).toBeLessThan(SLOW + 400);
  });

  test("SP8 cancelled by the caller while both are asked: both requests are ended", async () => {
    const t = await both(text("x"), ["https://dl.example/1"], () => ({ firstMs: NEVER }), () => ({ firstMs: NEVER }));
    const stop = new AbortController();
    const p = rejection(t.api.downloadBlobAsBytes(t.hash, { signal: stop.signal }));
    await sleep(SLOW + 100);
    stop.abort();
    expect(isS5AbortError(await p)).toBe(true);
    await sleep(5);
    expect([...t.peer, ...t.portal]).toHaveLength(2);
    expect([...t.peer, ...t.portal].every((r) => r.aborted())).toBe(true);
  });

  test("SP9 pieces of large files: the portal is asked only after the address has been given up", async () => {
    const content = text("a piece");
    const t = await both(content, ["https://dl.example/1"], () => ({ firstMs: NEVER }), () => ({ body: content }));
    expect(await t.api.downloadBlobAsBytes(t.hash, { cache: false })).toEqual(content);
    expect(t.portal[0].at - t.peer[0].at).toBeGreaterThan(SLOW + 900); // the second of waiting is still there
  });
});
