/**
 * Typed blob errors through FS5 (beta.57, D3 + K9–K11 + K18).
 *
 * The identity API now raises `S5BlobUnavailableError` / `S5BlobNotFoundError` with neutral
 * messages (no "not found" — downstream reads that as absence). FS5 must classify them by TYPE:
 *  - unavailable ⇒ `S5DirectoryLoadError { reason: 'blob-unavailable', retryable: true }`;
 *  - authoritative not-found ⇒ `S5DirectoryLoadError { reason: 'blob-not-found', retryable: false }`
 *    — a dangling entry, made visible (walkers surface it) and repairable;
 *  and carry the blob's `cid`, the sources tried (`attempts`) and `retryAfterMs` up to callers.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { FS5 } from "../../src/fs/fs5.js";
import { DirectoryWalker } from "../../src/fs/utils/walker.js";
import { isS5DirectoryLoadError } from "../../src/fs/errors.js";
import { S5BlobNotFoundError, S5BlobUnavailableError } from "../../src/identity/errors.js";
import { MockIdentity, RevisionCheckingMockAPI, deepKeyHex, hex } from "./helpers/revision-mock.js";

const ATTEMPTS = [
  { portal: "p2p", outcome: "timeout" as const },
  { portal: "portal.test", status: 503, outcome: "busy" as const },
];

function unavailable() {
  return new S5BlobUnavailableError("Blob unavailable: no source delivered it (p2p: timeout); retry after 4s", {
    cid: "zCID", cached: false, retryAfterMs: 4000, attempts: ATTEMPTS,
  });
}
function notStored() {
  return new S5BlobNotFoundError("Blob is not stored on any configured portal (portal.test: not stored)", {
    cid: "zCID", cached: false, attempts: [{ portal: "portal.test", status: 404, outcome: "not-found" }],
  });
}

/** Make downloads of ONE directory's current blob throw `err` (by registry key). */
function failDirBlob(api: RevisionCheckingMockAPI, dirKeyHex: string, err: () => Error, recordOpts?: any[]) {
  const entry = api.registry.get(dirKeyHex);
  const target = hex((entry.data as Uint8Array).slice(1));
  const orig = api.downloadBlobAsBytes.bind(api);
  (api as any).downloadBlobAsBytes = async (h: Uint8Array, opts?: any) => {
    recordOpts?.push(opts);
    const digest = h.length === 33 ? h.slice(1) : h;
    if (hex(digest) === target) throw err();
    return orig(h);
  };
}

async function rejection(p: Promise<unknown>): Promise<any> {
  return p.then((v) => { throw new Error(`expected a rejection, got ${String(v)}`); }, (e) => e);
}

describe("typed blob errors through FS5", () => {
  let api: RevisionCheckingMockAPI;
  let identity: MockIdentity;
  let aKey: string;

  beforeEach(async () => {
    api = new RevisionCheckingMockAPI();
    identity = new MockIdentity();
    const fs = new FS5(api as any, identity as any);
    await fs.ensureIdentityInitialized();
    await fs.put("home/a/x.txt", "x");
    aKey = await deepKeyHex(api, identity, "home", "a");
  });

  test("T3.5 unavailable ⇒ S5DirectoryLoadError 'blob-unavailable' carrying cid, attempts and retryAfterMs", async () => {
    failDirBlob(api, aKey, unavailable);
    const err = await rejection(new FS5(api as any, identity as any).get("home/a/x.txt"));
    expect(isS5DirectoryLoadError(err)).toBe(true);
    expect(err).toMatchObject({ reason: "blob-unavailable", retryable: true, retryAfterMs: 4000, cid: "zCID" });
    expect(err.attempts).toEqual(ATTEMPTS);
  });

  test("K9 authoritative not-found ⇒ S5DirectoryLoadError 'blob-not-found', not retryable", async () => {
    failDirBlob(api, aKey, notStored);
    const err = await rejection(new FS5(api as any, identity as any).get("home/a/x.txt"));
    expect(isS5DirectoryLoadError(err)).toBe(true);
    expect(err).toMatchObject({ reason: "blob-not-found", retryable: false, cid: "zCID" });
  });

  test("K9 a dangling directory is surfaced by the walker, never silently skipped", async () => {
    failDirBlob(api, aKey, notStored);
    const walker = new DirectoryWalker(new FS5(api as any, identity as any), "home");
    const err = await rejection((async () => { for await (const _ of walker.walk({ recursive: true })) { /* drain */ } })());
    expect(err).toMatchObject({ reason: "blob-not-found" });
  });

  test("K11 repairDirectory acts on 'blob-not-found' (the truly dangling case)", async () => {
    failDirBlob(api, aKey, notStored);
    const res = await new FS5(api as any, identity as any).repairDirectory("home/a");
    expect(res.repaired).toBe(true);
  });

  test("T3.8 repairDirectory's diagnostic read asks the network directly (bypassCache)", async () => {
    const seen: any[] = [];
    failDirBlob(api, aKey, unavailable, seen);
    await new FS5(api as any, identity as any).repairDirectory("home/a");
    expect(seen).toContainEqual({ bypassCache: true });
  });

  test("T3.9 readFromPublicDirectory: a file the directory does not hold ⇒ undefined; a held file whose blob is missing ⇒ typed retryable", async () => {
    const owner = new FS5(api as any, identity as any);
    const pub = await owner.getPublicDirectoryKey("home/a");
    const reader = new FS5(api as any); // no identity

    expect(await reader.readFromPublicDirectory(pub, "absent.txt")).toBeUndefined();

    const orig = api.downloadBlobAsBytes.bind(api);
    // The file-content blob only: directory loads still work.
    const dirBlob = hex((api.registry.get(aKey).data as Uint8Array).slice(1));
    (api as any).downloadBlobAsBytes = async (h: Uint8Array) => {
      const digest = h.length === 33 ? h.slice(1) : h;
      if (hex(digest) !== dirBlob && api.registry.size > 0) {
        const isDir = [...api.registry.values()].some((e: any) => hex((e.data as Uint8Array).slice(1)) === hex(digest));
        if (!isDir) throw unavailable();
      }
      return orig(h);
    };
    const err = await rejection(reader.readFromPublicDirectory(pub, "x.txt"));
    expect(isS5DirectoryLoadError(err)).toBe(true);
    expect(err).toMatchObject({ reason: "blob-unavailable", retryable: true });

    // A bare-node reader sees S5Node's legacy text error — still typed, never undefined.
    (api as any).downloadBlobAsBytes = async (h: Uint8Array) => {
      const digest = h.length === 33 ? h.slice(1) : h;
      const isDir = [...api.registry.values()].some((e: any) => hex((e.data as Uint8Array).slice(1)) === hex(digest));
      if (!isDir) throw new Error("Blob not found: 404 not found (hash: x)");
      return orig(h);
    };
    expect(isS5DirectoryLoadError(await rejection(reader.readFromPublicDirectory(pub, "x.txt")))).toBe(true);
  });
});

describe("T3.6 S5Node accepts an options object (a bare node is FS5's api without an identity)", () => {
  test("downloadBlobAsBytes(hash, { timeoutMs }) is still bounded", async () => {
    const { S5Node } = await import("../../src/node/node.js");
    const { JSCryptoImplementation } = await import("../../src/api/crypto/js.js");
    const node = new S5Node(new JSCryptoImplementation());
    (node as any).p2p = { sendHashRequest() {}, blobLocations: new Map() };
    const started = Date.now();
    const err = await rejection(node.downloadBlobAsBytes(new Uint8Array(33).fill(7), { timeoutMs: 300 } as any));
    expect(String(err.message)).toMatch(/Blob not found/); // node-level text unchanged
    expect(Date.now() - started).toBeLessThan(2000);
  }, 6000);
});

describe("CR8 a dangling branch does not break searches", () => {
  test("cidToPath skips a directory whose blob is not stored and still finds a CID elsewhere", async () => {
    const { FS5Advanced } = await import("../../src/fs/fs5-advanced.js");
    const api = new RevisionCheckingMockAPI();
    const identity = new MockIdentity();
    const fs = new FS5(api as any, identity as any);
    await fs.ensureIdentityInitialized();
    await fs.put("home/a/x.txt", "x");
    await fs.put("home/b/y.txt", "y");
    const adv = new FS5Advanced(fs);
    const cid = await adv.pathToCID("home/b/y.txt");
    failDirBlob(api, await deepKeyHex(api, identity, "home", "a"), notStored);
    const found = await new FS5Advanced(new FS5(api as any, identity as any)).cidToPath(cid);
    expect(found).toBe("home/b/y.txt");
  });
});
