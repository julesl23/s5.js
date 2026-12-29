/**
 * A portal in memory for the large-file suites: the real `S5APIWithIdentity` (with its back-off and
 * cool-down) in front of a scripted HTTP client. It records when every request began and ended, so
 * that a test can say how many ran at once and that none was left running.
 */
import { FS5 } from "../../../src/fs/fs5.js";
import { S5APIWithIdentity } from "../../../src/identity/api.js";
import { BlobIdentifier } from "../../../src/identifier/blob.js";
import { S5UserIdentity } from "../../../src/identity/identity.js";
import { generatePhrase } from "../../../src/identity/seed_phrase/seed_phrase.js";
import type { KeyValueStore } from "../../../src/kv/kv.js";
import { MemoryLevelStore } from "../../../src/kv/memory_level.js";
import { crypto, FAST_RETRY, testIdentity, uniqueHost } from "../../identity/helpers/portal-harness.js";
import type { UploadInternals } from "../../../src/fs/large-upload.js";
import { CHUNK, hexOf } from "./reader.js";

export { crypto, uniqueHost };

/** Pieces of 2 chunks, and "one upload" holds 2 chunks: a film of a few MB has many pieces. */
export const SMALL: UploadInternals = { chunksPerPiece: 2, maxUploadSize: 2 * (CHUNK + 16), baseDelayMs: 10, maxDelayMs: 40, timeoutMs: 2000 };
export const PIECE = 2 * CHUNK;
export const newIdentity = () => S5UserIdentity.fromSeedPhrase(generatePhrase(crypto), crypto);

export interface UploadRequest {
  n: number;
  bytes: Uint8Array;
  hash: string;
  startedAt: number;
  endedAt?: number;
  aborted?: boolean;
}

/** What the portal does with a request: a status, a lost connection, silence; default: store it. */
export type Fault = { status: number; headers?: Record<string, string>; body?: string } | "lost" | "silent" | "stored-but-answer-lost" | undefined;

export class FakeUploads {
  stored = new Map<string, Uint8Array>();
  requests: UploadRequest[] = [];
  downloads: string[] = [];
  /** Every key made in the sessions of this portal. */
  keys = new Set<string>();
  running = 0;
  mostAtOnce = 0;
  /** Time the portal takes to store a blob. */
  delayMs = 0;
  onUpload?: (r: UploadRequest) => Fault | Promise<Fault>;
  onDownload?: (hash: string, n: number) => { status: number; body?: Uint8Array; headers?: Record<string, string> } | undefined;
  downloading = 0;
  mostDownloadsAtOnce = 0;
  /** The answer comes at once, the content when this has resolved. */
  beforeBody?: (hash: string, n: number, signal?: AbortSignal) => Promise<void>;

  fetch = async (url: string, init: any = {}): Promise<Response> => {
    if ((init.method ?? "GET") === "GET") return this.download(String(url), init.signal);
    const bytes = new Uint8Array(await init.body.get("file").arrayBuffer());
    const hash = hexOf(await crypto.hashBlake3(bytes));
    const r: UploadRequest = { n: this.requests.length, bytes, hash, startedAt: Date.now() };
    this.requests.push(r);
    this.running++;
    this.mostAtOnce = Math.max(this.mostAtOnce, this.running);
    try {
      const fault = await this.onUpload?.(r);
      if (fault === "silent") await this.untilAborted(init.signal, r);
      if (this.delayMs) await this.wait(this.delayMs, init.signal, r);
      init.signal?.throwIfAborted();
      if (fault === "lost") throw new TypeError("connection lost");
      if (typeof fault === "object") return new Response(fault.body ?? "", { status: fault.status, headers: fault.headers });
      this.stored.set(r.hash, bytes);
      if (fault === "stored-but-answer-lost") throw new TypeError("connection lost");
      const id = new BlobIdentifier(new Uint8Array([0x1e, ...Buffer.from(r.hash, "hex")]), bytes.length);
      return new Response(JSON.stringify({ cid: id.toBase58() }), { status: 200 });
    } finally {
      this.running--;
      r.endedAt = Date.now();
    }
  };

  private async download(url: string, signal?: AbortSignal): Promise<Response> {
    signal?.throwIfAborted();
    const hash = hexOf(BlobIdentifier.decode(url.split("/s5/blob/")[1]).hash.slice(-32));
    const n = this.downloads.push(hash) - 1;
    const special = this.onDownload?.(hash, n);
    if (this.delayMs) await this.wait(this.delayMs, signal);
    if (special) return new Response((special.body ?? "") as BodyInit, { status: special.status, headers: special.headers });
    const bytes = this.stored.get(hash);
    if (bytes && this.beforeBody) {
      this.mostDownloadsAtOnce = Math.max(this.mostDownloadsAtOnce, ++this.downloading);
      const body = (async () => {
        try {
          await Promise.race([this.beforeBody!(hash, n, signal), this.wait(2 ** 30, signal)]);
          return bytes;
        } finally {
          this.downloading--;
        }
      })();
      body.catch(() => {});
      return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => (await body).slice().buffer } as unknown as Response;
    }
    return bytes
      ? new Response(bytes as BodyInit, { status: 200 })
      : new Response("", { status: 404, headers: { "X-S5-Blob-Status": "not-found" } });
  }

  private wait(ms: number, signal?: AbortSignal, r?: UploadRequest): Promise<void> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => { clearTimeout(t); if (r) r.aborted = true; reject(signal.reason); }, { once: true });
    });
  }

  private untilAborted(signal: AbortSignal | undefined, r: UploadRequest): Promise<never> {
    return new Promise((_, reject) => signal?.addEventListener("abort", () => { r.aborted = true; reject(signal.reason); }, { once: true }));
  }
}

/** One browser session: an instance with its own memory over a store that survives it. */
export async function session(portal: FakeUploads, opts: { store?: KeyValueStore; identity?: S5UserIdentity; host?: string; portalRetry?: any } = {}) {
  const store = opts.store ?? (await MemoryLevelStore.open());
  const host = opts.host ?? uniqueHost(); // cool-downs are per host and shared by the whole process
  const recording = Object.create(crypto, {
    generateSecureRandomBytes: { value: (n: number) => { const b = crypto.generateSecureRandomBytes(n); if (n === 32) portal.keys.add(hexOf(b)); return b; } },
  });
  const node: any = {
    crypto: recording,
    ensureInitialized: async () => {},
    downloadBlobAsBytes: async () => { throw new Error("Blob not found: timeout"); }, // no peers: the portal answers
  };
  const api = new S5APIWithIdentity(node, opts.identity ?? (await testIdentity()), store, {
    portalRetry: { ...FAST_RETRY, baseDelayMs: 5, minCooldownMs: 10, maxCooldownMs: 80, ...opts.portalRetry },
    httpClient: { fetch: portal.fetch, FormData: globalThis.FormData },
  } as any);
  api.setPortalAuth(`https://${host}`, "token");
  return { api, store, host, fs: new FS5(api) };
}
