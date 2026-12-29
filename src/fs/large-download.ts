/**
 * Reading encrypted files of any size (beta.59), one piece at a time. See `encrypted-file.ts` for the
 * stored form.
 */
import type { S5APIInterface } from "../api/s5.js";
import { S5AbortError, isS5AbortError } from "../identity/errors.js";
import { MULTIHASH_BLAKE3 } from "../constants.js";
import { abortableSleep, linkAbort, throwIfAborted } from "../util/abort.js";
import { CHUNK_SIZE, decodePieceList, decryptFile, decryptedChunks, parseEncryptedCid, type PieceList } from "./encrypted-file.js";
import { S5EncryptedFileError } from "./errors.js";
import { GIVE_UP_AFTER_MS, REQUEST_TIMEOUT_MS } from "./large-upload.js";
import { Patience } from "./piece-sender.js";

export interface OpenFileOptions {
  /** Stops opening and reading (`S5AbortError`). */
  signal?: AbortSignal;
  /** Trouble in a row, without anything getting through, after which reading fails (default 10 minutes). */
  giveUpAfterMs?: number;
}

export interface EncryptedFile {
  /** Size of the content in bytes. */
  size: number;
  /** In how many pieces it is stored; 1: as one ordinary encrypted file. */
  pieces: number;
  /**
   * The content, decrypted. A piece (up to 33 MB) is loaded when the reader needs it; only that one is
   * in memory. `cancel()` stops the request that is running.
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
  const { hash, key, padding } = parseEncryptedCid(cid);
  const load = loader(api, options, internals);
  const stored = await load(hash, options.signal);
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
    stream: streamOf((cancelled) => contentOf(api, list, load, options.signal, cancelled)),
  };
}

type Load = (hash: Uint8Array, signal: AbortSignal | undefined) => Promise<Uint8Array>;

/** Download one blob; trouble is waited out as when sending. The hash is checked by the API. */
function loader(api: S5APIInterface, o: OpenFileOptions, internals: OpenInternals): Load {
  const timeoutMs = internals.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const patience = new Patience({ timeoutMs, giveUpAfterMs: o.giveUpAfterMs ?? GIVE_UP_AFTER_MS, ...internals });
  return async (hash, signal) => {
    for (;;) {
      throwIfAborted(signal, "read");
      const at = Date.now();
      try {
        const bytes = await api.downloadBlobAsBytes(new Uint8Array([MULTIHASH_BLAKE3, ...hash]), { cache: false, timeoutMs, signal });
        patience.worked();
        return bytes;
      } catch (e) {
        if (signal?.aborted) throw new S5AbortError("read", signal.reason);
        const { retryable, retryAfterMs } = e as { retryable?: unknown; retryAfterMs?: number };
        if (retryable !== true || isS5AbortError(e)) throw e;
        const pause = patience.failed(Math.max(0, Date.now() - at), retryAfterMs);
        if (pause === undefined) throw e;
        await abortableSleep(pause, signal, "read");
      }
    }
  };
}

async function* contentOf(
  api: S5APIInterface,
  list: PieceList,
  load: Load,
  signal: AbortSignal | undefined,
  cancelled: AbortSignal
): AsyncGenerator<Uint8Array> {
  let firstChunk = 0;
  let left = list.size;
  for (const piece of list.pieces) {
    // Linked for one request at a time: a stream nobody reads must not hold on to the app's signal.
    const stop = new AbortController();
    const unlink = [linkAbort(signal, stop), linkAbort(cancelled, stop)];
    let bytes: Uint8Array;
    try {
      bytes = await load(piece.hash, stop.signal);
    } finally {
      unlink.forEach((f) => f());
    }
    if (bytes.length !== piece.size) {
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
