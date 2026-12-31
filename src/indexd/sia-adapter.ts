/**
 * The ONE file that knows `@siafoundation/sia-storage` (D1.3). It is loaded with a dynamic import, so
 * nothing else pays for it, and it evens out what differs between the browser and the Node build (N13):
 * `appId`/`id`, numbers/bigints, `Uint8Array`/`Buffer`, `undefined`/`null`.
 */
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { APPROVAL_VALID_MS, SHARD_BYTES, type Profile } from "./assumed.js";
import { PortError, S5IndexdEnvironmentError, classifyFailure } from "./errors.js";
import type { ApprovalRequest, FeedCursor, FeedEvent, IndexdApp, PortAccount, SentObject, SiaConnector, SiaPort, SlabPart } from "./port.js";

const SDK_FUNCTIONS = ["initSia", "Builder", "AppKey", "PinnedObject", "Sdk", "validateRecoveryPhrase"];
const SDK_METHODS = ["uploadPacked", "pinObject", "deleteObject", "object", "download", "objectEvents", "objectEventSummaries", "pruneSlabs", "account"];

const isNode = () => typeof process !== "undefined" && !!process.versions?.node;

/** Load and check the SDK. `load` is replaced in tests. */
export async function loadSdk(load: () => Promise<any> = () => import("@siafoundation/sia-storage")): Promise<any> {
  let sdk: any;
  try {
    sdk = await load();
    sdk = typeof sdk?.Builder === "function" ? sdk : sdk?.default ?? sdk;
  } catch (e: any) {
    const text = String(e?.message ?? e);
    // The addon of the Node build: there is none for this system, or the system is too old for it.
    if (/native addon|ERR_DLOPEN_FAILED/i.test(`${text} ${e?.code}`)) throw new S5IndexdEnvironmentError("platform", text);
    throw new S5IndexdEnvironmentError("sdk-missing", text);
  }
  const ok = SDK_FUNCTIONS.every((f) => typeof sdk?.[f] === "function") && SDK_METHODS.every((m) => typeof sdk.Sdk.prototype?.[m] === "function");
  if (!ok) throw new S5IndexdEnvironmentError("sdk-version");
  await sdk.initSia();
  return sdk;
}

/** What has to be right before the first request (D10). */
export async function checkSurroundings(sdk: any): Promise<void> {
  if (isNode()) return;
  if (typeof (globalThis as any).WebTransport !== "function") throw new S5IndexdEnvironmentError("webtransport-unavailable");
  if (await sdk.detectPrivateRelay?.().catch(() => false)) throw new S5IndexdEnvironmentError("private-relay");
}

/** Run a call of the SDK; every failure becomes a recognised `PortError`. */
async function ask<T>(work: () => T | Promise<T>): Promise<T> {
  try { return await work(); } catch (e) { throw classifyFailure(e); }
}
const bytesFor = (b: Uint8Array): any => (isNode() ? Buffer.from(b.buffer, b.byteOffset, b.length) : b);

export async function siaConnector(indexerUrl: string, app: IndexdApp, load?: () => Promise<any>): Promise<SiaConnector> {
  const sdk = await loadSdk(load);
  await checkSurroundings(sdk);
  const { id, ...rest } = app;
  const meta = isNode() ? { ...rest, id: bytesFor(hexToBytes(id)) } : { ...rest, appId: id };
  const builder = () => new sdk.Builder(indexerUrl, meta);
  return {
    checkPhrase: (phrase) => void sdk.validateRecoveryPhrase(phrase),
    connect: (appKey) => ask(async () => {
      const connected = await builder().connected(new sdk.AppKey(bytesFor(appKey)));
      return connected ? new SdkPort(connected) : undefined;
    }),
    async requestApproval(): Promise<ApprovalRequest> {
      const b = builder();
      await ask(() => b.requestConnection());
      const until = Date.now() + APPROVAL_VALID_MS;
      return {
        url: b.responseUrl(),
        async approved() {
          try {
            await ask(() => b.waitForApproval());
          } catch (e) {
            // Refused and expired get the same answer (R2-21); only the time tells them apart.
            if (e instanceof PortError && e.kind === "rejected" && Date.now() >= until) throw new PortError("expired", e.text);
            throw e;
          }
          return {
            register: (phrase) => ask(async () => {
              const connected = await b.register(phrase);
              return { port: new SdkPort(connected), appKey: new Uint8Array(connected.appKey().export()) };
            }),
          };
        },
      };
    },
  };
}

class Sent implements SentObject {
  readonly id: string;
  readonly size: number;
  constructor(readonly object: any) {
    this.id = object.id();
    this.size = Number(object.size());
  }
}

class SdkPort implements SiaPort {
  constructor(private readonly sdk: any) {}

  async list(after: FeedCursor | undefined, limit: number): Promise<FeedEvent[]> {
    const page = await this.use<any[]>(() => this.sdk.objectEventSummaries(cursorOf(after), limit));
    return page.map((e) => {
      const o = e.object;
      return {
        id: e.id,
        at: e.updatedAt.getTime(),
        deleted: e.deleted || !o,
        ...(!e.deleted && o ? { object: { size: Number(o.size), metadata: new Uint8Array(o.metadata), createdAt: o.createdAt.getTime() } } : {}),
      };
    });
  }

  async listSlabs(after: FeedCursor | undefined, limit: number): Promise<Array<FeedCursor & { slabs?: SlabPart[] }>> {
    const page = await this.use<any[]>(() => this.sdk.objectEvents(cursorOf(after), limit));
    return page.map((e) => ({
      id: e.id,
      at: e.updatedAt.getTime(),
      ...(!e.deleted && e.object
        ? { slabs: e.object.slabs().map((s: any) => ({ slab: nameOf(s.encryptionKey), length: Number(s.length), slabBytes: Number(s.minShards) * SHARD_BYTES })) }
        : {}),
    }));
  }

  async exists(id: string): Promise<boolean> {
    try {
      await this.use(() => this.sdk.object(id));
      return true;
    } catch (e) {
      if (e instanceof PortError && e.kind === "gone") return false;
      throw e;
    }
  }

  read(id: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.use(async () => readAll(this.sdk.download(await this.sdk.object(id)), signal));
  }

  async send(items: Array<{ data: Uint8Array | ReadableStream<Uint8Array>; metadata: Uint8Array }>, profile: Profile, signal?: AbortSignal): Promise<SentObject[]> {
    const packed = this.sdk.uploadPacked({ dataShards: profile.data, parityShards: profile.parity });
    const cancel = () => packed.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await this.use(async () => {
        for (const { data } of items) await packed.add(data instanceof ReadableStream ? data : streamOf(data));
        const objects: any[] = await packed.finalize();
        if (objects.length !== items.length) throw new Error("the SDK returned another number of objects than were added");
        return objects.map((o, i) => (o.updateMetadata(bytesFor(items[i].metadata)), new Sent(o)));
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  pin(object: SentObject): Promise<void> { return this.use(() => this.sdk.pinObject((object as Sent).object)); }
  touch(id: string): Promise<void> { return this.use(async () => this.sdk.pinObject(await this.sdk.object(id))); }
  remove(id: string): Promise<void> { return this.use(() => this.sdk.deleteObject(id)); }
  prune(before?: number): Promise<void> { return this.use(() => this.sdk.pruneSlabs(before === undefined ? undefined : new Date(before))); }

  async account(): Promise<PortAccount> {
    const a = await this.use<any>(() => this.sdk.account());
    return { maxBytes: Number(a.maxPinnedData), usedBytes: Number(a.pinnedData), remainingBytes: Number(a.remainingStorage) };
  }

  /** The browser build cannot be freed while a call uses it, so that waits for the last one (CR7). */
  close(): void { this.closing = true; this.freeIfIdle(); }
  private closing = false;
  private running = 0;
  private freeIfIdle(): void {
    if (!this.closing || this.running > 0) return;
    this.closing = false;
    try { this.sdk.free?.(); } catch { /* it is given up anyway */ }
  }
  private use<T>(work: () => Promise<T>): Promise<T> {
    this.running++;
    return ask(work).finally(() => { this.running--; this.freeIfIdle(); });
  }
}

/** A slab's name: its key, which is a Buffer in Node and text in the browser build (CR6). */
const nameOf = (key: Uint8Array | string): string => (typeof key === "string" ? key : bytesToHex(new Uint8Array(key)));

const cursorOf = (after: FeedCursor | undefined) => (after ? { id: after.id, after: new Date(after.at) } : undefined);

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      // A copy: the SDK may keep or transfer what it is given.
      controller.enqueue(bytes.slice(at, (at += 1024 * 1024)));
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<Uint8Array> {
  const reader = stream.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const parts: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      length += value.length;
    }
    const all = new Uint8Array(length);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    return all;
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
