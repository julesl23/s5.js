/**
 * A fake S5 network + portal for the account-record suites (beta.57, Phase 2).
 *
 * One `FakeNetwork` holds what the real world holds: blobs, registry entries, and the portal's
 * registered accounts. `node()` gives a stub S5Node over it (registry + P2P download);
 * `fetch` is the portal's HTTP surface (upload, /s5/blob with the K25 signal, account
 * register/login with real challenge round-trips). Knobs model the failure modes:
 *  - `blobsUnavailableFrom` — blobs uploaded from this point on cannot be fetched (P2P times
 *    out; the portal answers a 404 WITHOUT the authoritative header ⇒ "unavailable");
 *  - `notStored` — the portal answers the authoritative 404 for these digests;
 *  - `busy` — every portal request gets 503 + Retry-After;
 *  - `noPeers` — a registry read with no local entry cannot be asked of anyone;
 *  - `silentReads` — the next N registry reads of an existing key come back empty (slow peer);
 *  - `failUploads` — the next N uploads get 503;
 *  - `dropRegisterResponse` — the portal registers the account but the client sees a network error.
 */
import { BlobIdentifier } from "../../../src/identifier/blob.js";
import { S5RegistryUnavailableError } from "../../../src/node/errors.js";
import { base64UrlNoPaddingEncode } from "../../../src/util/base64.js";
import { crypto } from "./portal-harness.js";

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");

export class FakeNetwork {
  blobs = new Map<string, Uint8Array>();
  registry = new Map<string, any>();
  accounts = new Set<string>();
  registrations = 0;
  logins = 0;
  registryWrites = 0;
  registryReads = 0;
  requests: { url: string; method: string; at: number }[] = [];

  uploadCount = 0;
  blobsUnavailableFrom = Infinity;
  notStored = new Set<string>();
  busy = false;
  noPeers = false;
  silentReads = 0;
  failUploads = 0;
  dropRegisterResponse = false;
  /** The portal registers the account, then never answers (until the client aborts). */
  hangRegisterResponse = false;
  /** Every registry read takes this long. */
  slowRegistryMs = 0;
  p2pDown = false;
  private uploadSeq = new Map<string, number>();

  constructor(readonly host = "portal.fake") {}

  /** Make every blob uploaded from now on unfetchable (the record's next blob, etc.). */
  markBlobsUnavailableFromNow(): void {
    this.blobsUnavailableFrom = this.uploadCount;
  }

  /** Make every blob currently stored unfetchable. */
  markAllBlobsUnavailable(): void {
    this.blobsUnavailableFrom = -1;
  }

  restoreBlobs(): void {
    this.blobsUnavailableFrom = Infinity;
    this.notStored.clear();
  }

  private unavailable(digest: string): boolean {
    const seq = this.uploadSeq.get(digest);
    return seq === undefined || seq >= this.blobsUnavailableFrom || this.blobsUnavailableFrom === -1;
  }

  node(): any {
    return {
      crypto,
      ensureInitialized: async () => {},
      registryGet: async (pk: Uint8Array, opts?: { requireAnswer?: boolean }) => {
        this.registryReads++;
        if (this.slowRegistryMs > 0) await new Promise((r) => setTimeout(r, this.slowRegistryMs));
        const e = this.registry.get(hex(pk));
        if (e && this.silentReads > 0) {
          this.silentReads--;
          return undefined;
        }
        if (e) return { ...e, data: (e.data as Uint8Array).slice() };
        if (opts?.requireAnswer && this.noPeers) throw new S5RegistryUnavailableError();
        return undefined;
      },
      registrySet: async (entry: any) => {
        const key = hex(entry.pk);
        const existing = this.registry.get(key);
        if (existing && existing.revision >= entry.revision) throw new Error("Revision number too low");
        this.registry.set(key, entry);
        this.registryWrites++;
      },
      downloadBlobAsBytes: async (hash: Uint8Array) => {
        const digest = hex(hash.length === 33 ? hash.slice(1) : hash);
        if (this.p2pDown || !this.blobs.has(digest) || this.unavailable(digest)) {
          throw new Error("Blob not found: timeout (hash: fake)");
        }
        return this.blobs.get(digest)!.slice();
      },
    };
  }

  fetch = async (url: string, init: any = {}): Promise<Response> => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    this.requests.push({ url, method, at: Date.now() });
    if (this.busy) return new Response("busy", { status: 503, headers: { "Retry-After": "1" } });
    const path = u.pathname;

    if (path === "/s5/upload" && method === "POST") {
      if (this.failUploads > 0) {
        this.failUploads--;
        return new Response("overloaded", { status: 503 });
      }
      const file = (init.body as FormData).get("file") as File;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const digest = await crypto.hashBlake3(bytes);
      this.blobs.set(hex(digest), bytes);
      this.uploadSeq.set(hex(digest), this.uploadCount++);
      const bid = new BlobIdentifier(new Uint8Array([0x1e, ...digest]), bytes.length);
      return new Response(JSON.stringify({ cid: bid.toBase58() }), { status: 200 });
    }

    if (path.startsWith("/s5/blob/")) {
      const bid = BlobIdentifier.decode(decodeURIComponent(path.slice("/s5/blob/".length)));
      const digest = hex(bid.hash.slice(1));
      if (this.notStored.has(digest)) {
        return new Response('{"error":"blob-not-found"}', { status: 404, headers: { "X-S5-Blob-Status": "not-found" } });
      }
      if (!this.blobs.has(digest) || this.unavailable(digest)) return new Response("", { status: 404 });
      return new Response(this.blobs.get(digest)!.slice(), { status: 200 });
    }

    const challenge = () =>
      new Response(JSON.stringify({ challenge: base64UrlNoPaddingEncode(new Uint8Array(32).fill(9)) }), { status: 200 });

    if (path === "/s5/account/register") {
      if (method === "GET") return challenge();
      const body = JSON.parse(init.body);
      this.registrations++;
      this.accounts.add(body.pubKey);
      if (this.dropRegisterResponse) {
        this.dropRegisterResponse = false;
        throw new TypeError("network connection lost");
      }
      if (this.hangRegisterResponse) {
        this.hangRegisterResponse = false;
        return new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        });
      }
      return new Response(JSON.stringify({ authToken: `tok-${body.pubKey}` }), { status: 200 });
    }

    if (path === "/s5/account/login") {
      if (method === "GET") return challenge();
      const body = JSON.parse(init.body);
      this.logins++;
      if (!this.accounts.has(body.pubKey)) return new Response("no such account", { status: 401 });
      return new Response(JSON.stringify({ authToken: `tok-${body.pubKey}` }), { status: 200 });
    }

    return new Response("", { status: 400 });
  };
}
