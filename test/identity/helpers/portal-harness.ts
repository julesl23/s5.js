/**
 * Harness for the portal load-protection suites (beta.57).
 *
 * A real `S5APIWithIdentity` over a stub node, with its HTTP client replaced by a scripted
 * fetch that records every request (URL, method, time, signal). Delays and the jitter RNG are
 * injected through `portalRetry`, so nothing here needs fake timers.
 *
 * The portal cool-down state is module-level by design (shared by every API instance in the
 * realm), so each test should use its own portal host — `uniqueHost()`.
 */
import { JSCryptoImplementation } from "../../../src/api/crypto/js.js";
import { S5APIWithIdentity } from "../../../src/identity/api.js";
import { S5UserIdentity } from "../../../src/identity/identity.js";
import { generatePhrase } from "../../../src/identity/seed_phrase/seed_phrase.js";
import { MemoryLevelStore } from "../../../src/kv/memory_level.js";
import { BlobIdentifier } from "../../../src/identifier/blob.js";

export const crypto = new JSCryptoImplementation();

let identityPromise: Promise<S5UserIdentity> | undefined;
export function testIdentity(): Promise<S5UserIdentity> {
  return (identityPromise ??= S5UserIdentity.fromSeedPhrase(generatePhrase(crypto), crypto));
}

let hostCounter = 0;
export function uniqueHost(): string {
  return `portal-${Date.now().toString(36)}-${++hostCounter}.test`;
}

export type Scripted =
  | { status: number; body?: string; headers?: Record<string, string> }
  | { throws: unknown }
  | { hang: true };

export interface RecordedRequest {
  url: string;
  method: string;
  at: number;
  signal?: AbortSignal;
}

/** A fetch that answers from a per-call script (last entry repeats) and records every call. */
export function scriptedFetch(script: Scripted[] | ((req: RecordedRequest, n: number) => Scripted)) {
  const requests: RecordedRequest[] = [];
  const fetch = async (url: string, init: any = {}) => {
    const req: RecordedRequest = { url: String(url), method: init.method ?? "GET", at: Date.now(), signal: init.signal };
    requests.push(req);
    const n = requests.length - 1;
    const step = typeof script === "function" ? script(req, n) : script[Math.min(n, script.length - 1)];
    if ("throws" in step) throw step.throws;
    if ("hang" in step) {
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    }
    return new Response(step.body ?? "", { status: step.status, headers: step.headers });
  };
  return { fetch, requests };
}

export const FAST_RETRY = {
  baseDelayMs: 40,
  maxDelayMs: 400,
  minCooldownMs: 150,
  maxCooldownMs: 1200,
  random: () => 0.5,
};

export async function makeApi(opts: {
  host?: string;
  hosts?: string[];
  fetch: (url: string, init?: any) => Promise<any>;
  node?: Record<string, unknown>;
  portalRetry?: Record<string, unknown>;
  blobMissCache?: Record<string, unknown>;
}) {
  const node = {
    crypto,
    ensureInitialized: async () => {},
    ...opts.node,
  } as any;
  const api = new S5APIWithIdentity(node, await testIdentity(), await MemoryLevelStore.open(), {
    portalRetry: { ...FAST_RETRY, ...opts.portalRetry },
    blobMissCache: opts.blobMissCache,
  } as any);
  for (const h of opts.hosts ?? (opts.host ? [opts.host] : [])) {
    api.setPortalAuth(`https://${h}`, "token");
  }
  (api as any).httpClientCache = { fetch: opts.fetch, FormData: globalThis.FormData };
  return api;
}

/** The success response a portal gives for an upload of `bytes`. */
export async function uploadOk(bytes: Uint8Array): Promise<Scripted> {
  const hash = await crypto.hashBlake3(bytes);
  const bid = new BlobIdentifier(new Uint8Array([0x1e, ...hash]), bytes.length);
  return { status: 200, body: JSON.stringify({ cid: bid.toBase58() }) };
}

export async function rejection(p: Promise<unknown>): Promise<any> {
  return p.then(
    (v) => { throw new Error(`expected a rejection, got ${String(v)}`); },
    (e) => e
  );
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
