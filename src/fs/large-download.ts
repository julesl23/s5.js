/**
 * Reading encrypted files of any size (beta.59), a few pieces at a time (beta.60). See `encrypted-file.ts`
 * for the stored form.
 */
import type { S5APIInterface } from "../api/s5.js";
import { isS5AbortError, isS5BlobUnavailableError } from "../identity/errors.js";
import { MULTIHASH_BLAKE3 } from "../constants.js";
import { abortableSleep, linkAbort, throwIfAborted } from "../util/abort.js";
import { CHUNK_SIZE, decodePieceList, decryptFile, decryptedChunks, parseEncryptedCid, type PieceList } from "./encrypted-file.js";
import { S5EncryptedFileError } from "./errors.js";
import { GIVE_UP_AFTER_MS, REQUEST_TIMEOUT_MS } from "./large-upload.js";
import { Patience, QUICK, SLOW } from "./piece-sender.js";

/**
 * Time a peer has to begin sending a piece. On a real portal every third piece took more than the usual
 * 3 s, the longest 6.4 s. Less than the 10 s `S5Node` has for finding a source: with all of that spent on a
 * peer that never answers, the next one would not be asked.
 */
export const PIECE_HEADERS_TIMEOUT_MS = 8000;

export interface OpenFileOptions {
  /** Stops opening and reading (`S5AbortError`). */
  signal?: AbortSignal;
  /** Trouble in a row, without anything getting through, after which reading fails (default 10 minutes). */
  giveUpAfterMs?: number;
  /**
   * Pieces loaded at the same time, 1 to 6 (default 3), once the first one is there. That many are in
   * memory at most, 33 MB each.
   */
  parallel?: number;
}

export interface EncryptedFile {
  /** Size of the content in bytes. */
  size: number;
  /** In how many pieces it is stored; 1: as one ordinary encrypted file. */
  pieces: number;
  /**
   * The content, decrypted. Nothing is loaded before the first read, and never more than the next pieces
   * (`parallel`). `cancel()` stops the requests that are running.
   */
  stream: ReadableStream<Uint8Array>;
}

/** For tests: short times. */
export interface OpenInternals {
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
}

export async function openFileEncrypted(
  api: S5APIInterface,
  cid: string | Uint8Array,
  options: OpenFileOptions = {},
  internals: OpenInternals = {}
): Promise<EncryptedFile> {
  const parallel = options.parallel ?? 3;
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 6) {
    throw new RangeError("parallel must be a whole number from 1 to 6");
  }
  const { hash, key, padding } = parseEncryptedCid(cid);
  const stored = await new Loader(api, [hash], 1, options, internals, [options.signal]).piece(0);
  // Up to beta.58 an empty file was stored as a tag alone, under the chunk number -1.
  const file = stored.length === 16 ? new Uint8Array(0) : await decryptFile(api.crypto, stored, key, padding);
  const list = decodePieceList(file);
  if (!list) return { size: file.length, pieces: 1, stream: streamOf(async function* () {
    for (let at = 0; at < file.length; at += CHUNK_SIZE) {
      throwIfAborted(options.signal, "read");
      yield file.subarray(at, at + CHUNK_SIZE);
    }
  }) };
  return {
    size: list.size,
    pieces: list.pieces.length,
    stream: streamOf((cancelled) => {
      const hashes = list.pieces.map((p) => p.hash);
      const loader = new Loader(api, hashes, parallel, options, internals, [options.signal, cancelled], PIECE_HEADERS_TIMEOUT_MS);
      return contentOf(api, list, loader, options.signal);
    }),
  };
}

type Result = { bytes: Uint8Array } | { error: unknown; ms: number };

interface Load {
  result: Promise<Result>;
  stop: AbortController;
  running: boolean;
  /** Another one ran at the same time. */
  shared: boolean;
}

/**
 * Loads blobs in order, and the next ones ahead. Loading ahead is only an attempt: trouble is counted,
 * waited out and reported for the piece the reader waits for, and for no other. So three requests that
 * fail together are one failure, after a pause one request goes first, and an error comes only after
 * everything before it has been handed out. The hashes are checked by the API.
 */
class Loader {
  private readonly loads = new Map<number, Load>();
  private readonly patience: Patience;
  private readonly timeoutMs: number;
  /** Blobs at the same time; fewer than `parallel` on a line that is too slow for them. */
  private limit: number;
  private quickInARow = 0;
  /** The last blob waited for has come, and none has failed since. Only then more is loaded ahead. */
  private steady = false;
  private waitingFor = -1;

  constructor(
    private readonly api: S5APIInterface,
    private readonly hashes: Uint8Array[],
    private parallel: number,
    o: OpenFileOptions,
    internals: OpenInternals,
    /** Each of them stops everything. */
    private readonly signals: Array<AbortSignal | undefined>,
    private readonly headersTimeoutMs?: number
  ) {
    this.limit = parallel;
    this.timeoutMs = internals.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.patience = new Patience({ timeoutMs: this.timeoutMs, giveUpAfterMs: o.giveUpAfterMs ?? GIVE_UP_AFTER_MS, ...internals });
  }

  /** Blob `n`. The caller goes through them in order. */
  async piece(n: number): Promise<Uint8Array> {
    this.waitingFor = n;
    for (;;) {
      this.throwIfStopped();
      if (!this.loads.has(n)) this.start(n);
      if (this.steady) this.startNext(n);
      const load = this.loads.get(n)!;
      const r = await load.result;
      this.loads.delete(n);
      this.throwIfStopped();
      if ("bytes" in r) {
        this.patience.worked();
        this.steady = true;
        this.startNext(n);
        return r.bytes;
      }
      if (load.shared && (r.error as { retryable?: unknown })?.retryable === undefined) {
        // Without an identity the API does not say what is wrong. Alone it may work: tried once, and as it
        // cannot be known what the line can take, from now on they come one at a time.
        this.stop();
        this.limit = this.parallel = 1;
        continue;
      }
      const { retryable, retryAfterMs } = r.error as { retryable?: unknown; retryAfterMs?: number };
      if (retryable !== true || isS5AbortError(r.error)) throw r.error;
      let attemptMs = r.ms;
      if (load.shared && this.tooSlow(r)) {
        // Alone it gets the whole line, so the others make way, and counting starts anew.
        this.stop();
        this.patience.worked();
        attemptMs = 0;
      }
      const pause = this.patience.failed(attemptMs, retryAfterMs);
      if (pause === undefined) throw r.error;
      await this.stoppable((signal) => abortableSleep(pause, signal, "read"));
    }
  }

  /** Stop and forget everything that was loaded ahead. */
  stop(): void {
    for (const { stop } of this.loads.values()) stop.abort(new Error("not needed any more"));
    this.loads.clear();
  }

  private startNext(n: number): void {
    for (let i = n + 1; i < Math.min(n + this.limit, this.hashes.length); i++) if (!this.loads.has(i)) this.start(i);
  }

  private start(n: number): void {
    const others = [...this.loads.values()].filter((l) => l.running);
    others.forEach((l) => (l.shared = true));
    const at = Date.now();
    const stop = new AbortController();
    const load: Load = { stop, running: true, shared: others.length > 0, result: undefined! };
    this.loads.set(n, load);
    load.result = this.stoppable((signal) => this.api.downloadBlobAsBytes(new Uint8Array([MULTIHASH_BLAKE3, ...this.hashes[n]]), {
      cache: false,
      timeoutMs: this.timeoutMs,
      ...(this.headersTimeoutMs !== undefined && { headersTimeoutMs: this.headersTimeoutMs }),
      signal,
    }), stop).then(
      (bytes): Result => {
        load.running = false;
        this.quickInARow = Date.now() - at <= QUICK * this.timeoutMs ? this.quickInARow + 1 : 0;
        if (this.limit < this.parallel && this.quickInARow >= 3) {
          this.limit++;
          this.quickInARow = 0;
        }
        // The first one always comes alone and shows the speed: more only if all can arrive in time.
        if (!load.shared) this.limit = Math.max(1, Math.min(this.limit, Math.floor(this.timeoutMs / Math.max(1, Date.now() - at))));
        return { bytes };
      },
      (error): Result => {
        load.running = false;
        const r = { error, ms: Math.max(0, Date.now() - at) };
        if (this.loads.get(n) !== load) return r; // stopped by us
        this.steady = false;
        this.quickInARow = 0;
        if (this.tooSlow(r)) this.limit = 1;
        else if (load.shared && refused(r)) this.limit = Math.max(1, this.limit - 1);
        if (n !== this.waitingFor) this.loads.delete(n); // loaded again in its turn
        return r;
      }
    );
  }

  /** No content after a long time: the line is too slow for this many at once. */
  private tooSlow(r: { error: unknown; ms: number }): boolean {
    return r.ms >= SLOW * this.timeoutMs && isS5BlobUnavailableError(r.error) &&
      r.error.attempts.some((a) => !a.skipped && (a.outcome === "timeout" || a.outcome === "transient") && !(a.status! >= 400));
  }

  /** Linked while `work` runs only: a stream nobody reads must not hold on to the app's signal. */
  private async stoppable<T>(work: (signal: AbortSignal) => Promise<T>, stop = new AbortController()): Promise<T> {
    const unlink = this.signals.map((s) => linkAbort(s, stop));
    try {
      return await work(stop.signal);
    } finally {
      unlink.forEach((f) => f());
    }
  }

  private throwIfStopped(): void {
    for (const s of this.signals) throwIfAborted(s, "read");
  }
}

/** A portal said that it has too much to do. */
const refused = (r: { error: unknown }) =>
  isS5BlobUnavailableError(r.error) && r.error.attempts.some((a) => a.status === 429 || a.status === 503);

async function* contentOf(
  api: S5APIInterface,
  list: PieceList,
  loader: Loader,
  signal: AbortSignal | undefined
): AsyncGenerator<Uint8Array> {
  let firstChunk = 0;
  let left = list.size;
  try {
    for (let n = 0; n < list.pieces.length; n++) {
      let bytes: Uint8Array | undefined = await loader.piece(n);
      if (bytes.length !== list.pieces[n].size) {
        throw new S5EncryptedFileError("The encrypted file cannot be read: a piece has another size than its list says", "damaged");
      }
      for await (const chunk of decryptedChunks(api.crypto, bytes, list.key, firstChunk, false)) {
        throwIfAborted(signal, "read");
        // What comes after `size` is padding.
        const content = left < chunk.length ? chunk.subarray(0, left) : chunk;
        left -= content.length;
        if (content.length > 0) yield content;
        firstChunk++;
      }
      bytes = undefined; // or it would stay in memory while the next piece is waited for
    }
  } finally {
    loader.stop();
  }
}

/** A stream that asks the source only when it is read. */
function streamOf(source: (cancelled: AbortSignal) => AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  const cancelled = new AbortController();
  const chunks = source(cancelled.signal);
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel(reason) {
        cancelled.abort(reason);
        await chunks.return(undefined).catch(() => {});
      },
    },
    { highWaterMark: 0 }
  );
}
