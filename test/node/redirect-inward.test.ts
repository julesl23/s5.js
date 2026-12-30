/**
 * A redirect must not get round the rule for addresses inside the machine (review of the fixes,
 * 2026-12-30). Only the address a peer names was judged; the server behind it could answer
 * "302, go to http://127.0.0.1/…" and the request was made.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { S5Node } from "../../src/node/node.js";
import { JSCryptoImplementation } from "../../src/api/crypto/js.js";
import { base64UrlNoPaddingEncode } from "../../src/util/base64.js";

const crypto = new JSCryptoImplementation();
const data = new TextEncoder().encode("the blob");

async function setUp(answers: Record<string, () => any>, allowPrivateLocations = false) {
  const hash = Uint8Array.from([0x1e, ...(await crypto.hashBlake3(data))]);
  const node = new S5Node(crypto);
  const key = base64UrlNoPaddingEncode(Uint8Array.from([0x1f, ...hash.subarray(1)]));
  (node as any).p2p = {
    isConnectedToNetwork: true,
    sendHashRequest: () => {},
    allowPrivateLocations,
    blobLocations: new Map([[key, [{ parts: ["https://public.example/r"] }]]]),
  };
  const asked: Array<{ url: string; redirect: unknown }> = [];
  globalThis.fetch = (async (url: any, init: any) => {
    asked.push({ url: String(url), redirect: init?.redirect });
    const answer = answers[String(url)];
    if (!answer) throw new Error("no such server in this test: " + url);
    return answer();
  }) as any;
  return { node, hash, asked };
}
const redirect = (to: string, status = 302) => () => new Response(null, { status, headers: { location: to } });
const blob = () => new Response(data, { status: 200 });

describe("a download address that redirects", () => {
  let realFetch: typeof globalThis.fetch;
  beforeEach(() => { realFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = realFetch; });

  for (const inward of ["http://127.0.0.1:8080/latest/meta-data/", "http://169.254.169.254/latest/meta-data/", "http://localhost/x", "http://router/", "file:///etc/passwd", "/local-path-is-fine-but-then-inward"]) {
    test(`to ${inward}: the second request is never made`, async () => {
      const second = inward.startsWith("/") ? "http://10.0.0.1/x" : inward;
      const { node, hash, asked } = await setUp({
        "https://public.example/r": redirect(inward.startsWith("/") ? "/hop" : inward),
        "https://public.example/hop": redirect(second),
        [second]: blob,
      });
      await expect(node.downloadBlobAsBytes(hash, 1500, 500, 500)).rejects.toThrow(/Blob not found/);
      expect(asked.map((a) => a.url)).not.toContain(second);
      expect(asked.every((a) => a.redirect === "manual")).toBe(true);
    });
  }

  test("to another public address: followed, each step by hand, and the blob arrives", async () => {
    const { node, hash, asked } = await setUp({
      "https://public.example/r": redirect("/moved", 301),
      "https://public.example/moved": redirect("https://cdn.example/blob?sig=1", 307),
      "https://cdn.example/blob?sig=1": blob,
    });
    expect(await node.downloadBlobAsBytes(hash, 1500, 500, 500)).toEqual(data);
    expect(asked.map((a) => a.url)).toEqual(["https://public.example/r", "https://public.example/moved", "https://cdn.example/blob?sig=1"]);
  });

  test("in a circle: given up after a few steps", async () => {
    const { node, hash, asked } = await setUp({
      "https://public.example/r": redirect("https://public.example/b"),
      "https://public.example/b": redirect("https://public.example/r"),
    });
    await expect(node.downloadBlobAsBytes(hash, 1500, 500, 500)).rejects.toThrow(/Blob not found/);
    expect(asked.length).toBeLessThanOrEqual(7);
  });

  test("in a browser, where a redirect cannot be seen, it is left to the browser", async () => {
    const { node, hash, asked } = await setUp({});
    let n = 0;
    globalThis.fetch = (async (url: any, init: any) => {
      asked.push({ url: String(url), redirect: init?.redirect });
      return n++ === 0 ? { type: "opaqueredirect", status: 0, headers: new Headers() } : new Response(data, { status: 200 });
    }) as any;
    expect(await node.downloadBlobAsBytes(hash, 1500, 500, 500)).toEqual(data);
    expect(asked).toEqual([{ url: "https://public.example/r", redirect: "manual" }, { url: "https://public.example/r", redirect: "follow" }]);
  });

  test("when the app allows inside addresses, redirects are followed as before", async () => {
    const { node, hash, asked } = await setUp({ "https://public.example/r": blob }, true);
    expect(await node.downloadBlobAsBytes(hash, 1500, 500, 500)).toEqual(data);
    expect(asked).toEqual([{ url: "https://public.example/r", redirect: undefined }]);
  });
});
