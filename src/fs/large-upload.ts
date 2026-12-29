/**
 * Upload of encrypted files of any size (beta.59): in pieces, each an ordinary upload, with a list of
 * them at the end. See `encrypted-file.ts` for what is stored, `piece-sender.ts` for the sending and
 * `upload-progress.ts` for what is remembered.
 */
import type { S5APIInterface } from "../api/s5.js";
import { portalCooldownRemaining } from "../identity/portal-policy.js";
import { linkAbort, throwIfAborted } from "../util/abort.js";
import {
  CHUNK_SIZE,
  CHUNKS_PER_PIECE,
  MAX_UPLOAD_SIZE,
  beginsLikeList,
  buildEncryptedCid,
  encodePieceList,
  encryptChunks,
  hashOf,
  layoutOf,
} from "./encrypted-file.js";
import { S5EncryptedFileError } from "./errors.js";
import { sendAll, type SendOptions } from "./piece-sender.js";
import { UploadProgress, fileIdentity, type OpenedUpload } from "./upload-progress.js";

/** Below the 5 minutes after which portals (and Node's own `fetch`) cut a request. */
export const REQUEST_TIMEOUT_MS = 280000;
export const GIVE_UP_AFTER_MS = 600000;

export interface UploadFileProgress {
  /**
   * `"waiting"`: the portal or the connection has trouble, it goes on by itself. `"checking"`: all
   * pieces are stored; those of an earlier session are compared with the file, without network.
   */
  state: "uploading" | "waiting" | "checking";
  /** While waiting: time until the next try. */
  retryInMs?: number;
  /** While checking: pieces compared so far, and how many there are to compare. */
  checkedPieces?: number;
  piecesToCheck?: number;
  /** Bytes of the file (before encryption) that are stored. */
  uploadedBytes: number;
  totalBytes: number;
  uploadedPieces: number;
  totalPieces: number;
}

export interface UploadFileOptions {
  /** Cancels the upload (`S5AbortError`). What is stored stays remembered. */
  signal?: AbortSignal;
  onProgress?: (progress: UploadFileProgress) => void;
  /** Pieces at the same time, 1 to 6 (default 3). About 65 MB of memory each. */
  parallel?: number;
  /** `false`: forget an earlier, unfinished upload of this file and start again (default true). */
  resume?: boolean;
  /** Trouble in a row, without any piece getting through, after which the call fails (default 10 minutes). */
  giveUpAfterMs?: number;
  /**
   * Length of a film in seconds. Goes into the list of a film in pieces, so that a transcoder knows it
   * before it has the whole film.
   */
  duration?: number;
}

export interface UploadedFile {
  /** Everything needed to read the file, the key included: treat it like the file itself. */
  cid: string;
  /** Size of the file, and in how many pieces it is stored (1: as one ordinary encrypted file). */
  fileSize: number;
  pieces: number;
  /**
   * The parts of the CID, with the meaning they have in `uploadBlobEncrypted`. They describe the
   * stored file the CID names: the list of pieces, or the file itself if `pieces` is 1.
   */
  hash: Uint8Array;
  size: number;
  encryptionKey: Uint8Array;
  encryptedBlobHash: Uint8Array;
  padding: number;
}

/** For tests: small pieces and short times. */
export interface UploadInternals {
  chunksPerPiece?: number;
  maxUploadSize?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
}

/** Thrown inside only: begin again with a new key. */
class StartAgain {
  constructor(readonly why: "differs" | "gone" | "no-storage", readonly upload?: OpenedUpload) {}
}

/** Times a call begins again with saved progress. After that it goes on without: that always ends. */
const MAX_NEW_STARTS = 2;

/** Files being uploaded, per API instance. */
const underWay = new WeakMap<object, Set<string>>();

/** API instances for which it has been said that nothing can be remembered. */
const told = new WeakSet<object>();

/** Without this the app would learn of it only after a restart, when hours of upload begin again. */
function tellNotRemembered(api: object, why: string): void {
  if (told.has(api)) return;
  told.add(api);
  console.warn(`[s5.js] uploadFileEncrypted: this upload works, but cannot be continued after a restart: ${why}.`);
}

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const fileChanged = () =>
  new S5EncryptedFileError("The file on this device has changed since the upload began, or cannot be read any more", "file-changed");
const alreadyUploading = () =>
  new S5EncryptedFileError("This file is being uploaded by another call right now", "already-uploading");

/** Reading errors that mean: this is not the file any more that was chosen. */
async function reading<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (e) {
    const name = (e as { name?: unknown })?.name;
    throw name === "NotReadableError" || name === "NotFoundError" ? fileChanged() : e;
  }
}

export async function uploadFileEncrypted(
  api: S5APIInterface,
  file: Blob,
  options: UploadFileOptions = {},
  internals: UploadInternals = {}
): Promise<UploadedFile> {
  const parallel = options.parallel ?? 3;
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 6) {
    throw new RangeError("parallel must be a whole number from 1 to 6");
  }
  const { duration } = options;
  if (duration !== undefined && !(typeof duration === "number" && duration > 0 && Number.isFinite(duration))) {
    throw new RangeError("duration must be a number of seconds greater than 0");
  }
  throwIfAborted(options.signal, "write");
  const fileId = fileIdentity(file);
  const busy = underWay.get(api) ?? new Set<string>();
  underWay.set(api, busy);
  if (fileId !== undefined && busy.has(fileId)) throw alreadyUploading();
  if (fileId !== undefined) busy.add(fileId);
  try {
    return await new Upload(api, file, fileId, { ...options, parallel }, internals).run();
  } finally {
    if (fileId !== undefined) busy.delete(fileId);
  }
}

/** Remove what is remembered about the upload of this file. The stored pieces stay on the portal. */
export async function forgetUpload(api: S5APIInterface, file: Blob): Promise<void> {
  const fileId = fileIdentity(file);
  const records = api.localRecords;
  if (fileId === undefined || !records) return;
  if (underWay.get(api)?.has(fileId)) throw alreadyUploading();
  await new UploadProgress(records, fileId, layoutOf(file.size).chunks).forget();
}

class Upload {
  private readonly layout;
  private readonly chunksPerPiece: number;
  private readonly send: SendOptions;
  private portal: string | undefined;
  /** Hashes of the pieces the portal has. */
  private stored = new Map<number, Uint8Array>();
  private totalPieces = 1;

  constructor(
    private readonly api: S5APIInterface,
    private readonly file: Blob,
    private readonly fileId: string | undefined,
    private readonly o: UploadFileOptions & { parallel: number },
    private readonly internals: UploadInternals
  ) {
    this.layout = layoutOf(file.size);
    this.chunksPerPiece = internals.chunksPerPiece ?? CHUNKS_PER_PIECE;
    this.send = {
      parallel: o.parallel,
      signal: o.signal,
      timeoutMs: internals.timeoutMs ?? REQUEST_TIMEOUT_MS,
      giveUpAfterMs: o.giveUpAfterMs ?? GIVE_UP_AFTER_MS,
      baseDelayMs: internals.baseDelayMs,
      maxDelayMs: internals.maxDelayMs,
      onWait: (ms) => this.report("waiting", { retryInMs: ms }),
    };
  }

  async run(): Promise<UploadedFile> {
    if (this.layout.encryptedSize <= (this.internals.maxUploadSize ?? MAX_UPLOAD_SIZE)) {
      const bytes = new Uint8Array(await reading(this.file.arrayBuffer()));
      if (bytes.length !== this.layout.size) throw fileChanged();
      // A file that begins like a list would be taken for one, so it gets a list itself.
      if (!beginsLikeList(bytes)) {
        this.report("uploading");
        await this.choosePortal();
        const one = await this.storeAsOne(bytes);
        this.stored.set(0, one.encryptedBlobHash);
        this.report("uploading");
        return { ...one, fileSize: bytes.length, pieces: 1 };
      }
    }
    this.totalPieces = Math.ceil(this.layout.chunks / this.chunksPerPiece);
    const key = await this.storePieces();
    const list = encodePieceList({
      size: this.layout.size,
      encryptedSize: this.layout.encryptedSize,
      padding: this.layout.padding,
      key,
      duration: this.o.duration,
      pieces: Array.from({ length: this.totalPieces }, (_, n) => ({
        hash: this.stored.get(n)!,
        size: this.plainSize(n) + (n === this.totalPieces - 1 ? this.layout.padding : 0) + this.chunksOf(n) * 16,
      })),
    });
    const one = await this.storeAsOne(list);
    this.report("uploading");
    return { ...one, fileSize: this.layout.size, pieces: this.totalPieces };
  }

  /** Store all pieces; the result is the key they are encrypted with. */
  private async storePieces(): Promise<Uint8Array> {
    const records = this.fileId === undefined ? undefined : this.api.localRecords;
    let progress = records && new UploadProgress(records, this.fileId!, this.layout.chunks);
    // Where this device cannot save anything, the upload goes on with a new key and without it.
    if (progress && this.o.resume === false) await progress.forget().catch(() => (progress = undefined));
    for (let starts = 0; ; starts++) {
      if (starts > MAX_NEW_STARTS) progress = undefined;
      try {
        return await this.storePiecesOnce(progress);
      } catch (e) {
        if (!(e instanceof StartAgain)) throw e;
        if (e.why === "no-storage") progress = undefined;
        else await progress?.forget(e.upload).catch(() => (progress = undefined));
      }
    }
  }

  private async storePiecesOnce(progress: UploadProgress | undefined): Promise<Uint8Array> {
    await this.choosePortal();
    const upload = await progress?.open(
      (h) => h.chunksPerPiece === this.chunksPerPiece && (h.portal === this.portal || this.hosts().includes(h.portal!)),
      () => ({ key: this.newKey(), chunksPerPiece: this.chunksPerPiece, portal: this.portal })
    );
    throwIfAborted(this.o.signal, "write");
    if (this.fileId !== undefined && !upload) {
      tellNotRemembered(this.api, this.api.localRecords
        ? "the progress could not be saved on this device"
        : "it needs a signed-in identity, and a store with `delete` and `putIfNewer` (see KeyValueStore)");
    }
    const key = upload?.key ?? this.newKey();
    if (upload) this.portal = upload.portal;
    const toCheck = [...(upload?.stored ?? [])];
    this.stored = new Map(toCheck);
    this.report("uploading");

    /** The contents that have their number in this call. */
    const claims = new Map<number, Uint8Array>();
    /** The only way to a request: encrypt piece `n`, and make sure the number is for this content only. */
    const prepare = async (n: number) => {
      const piece = await this.encrypt(n, key);
      const claimed = claims.get(n);
      if (claimed) {
        if (!equal(claimed, piece.hash)) throw fileChanged();
        return piece;
      }
      if (progress && upload) {
        let answer;
        try {
          answer = await progress.claim(upload, n, piece.hash);
        } catch (e) {
          if (this.stored.size === 0) throw new StartAgain("no-storage");
          throw e; // what is stored so far is worth more than going on without being able to resume
        }
        if (answer !== "ours") throw new StartAgain(answer, upload);
      }
      claims.set(n, piece.hash);
      return piece;
    };

    const stop = new AbortController();
    const unlink = linkAbort(this.o.signal, stop);
    let failure: { error: unknown } | undefined;
    const orStop = (work: Promise<void>) =>
      work.catch((error) => {
        failure ??= { error };
        stop.abort(error);
      });

    let sending = true;
    let checked = 0;
    const reportCheck = () => this.report("checking", { checkedPieces: checked, piecesToCheck: toCheck.length });
    const sendMissing = async () => {
      const missing = Array.from({ length: this.totalPieces }, (_, n) => n).filter((n) => !this.stored.has(n));
      await sendAll(
        missing,
        async (n, signal) => {
          const piece = await prepare(n);
          await this.uploadBlob(piece.blob, piece.hash, signal);
          this.stored.set(n, piece.hash);
          // Without the mark the piece is only sent once more after a restart.
          if (upload) await progress!.markStored(upload, n, piece.hash).catch(() => {});
          this.report("uploading");
        },
        { ...this.send, signal: stop.signal }
      );
      sending = false;
      if (checked < toCheck.length) reportCheck();
    };
    /** Name, size and date are no proof: a film must not be put together from two versions. */
    const checkStored = async () => {
      for (const [n, hash] of toCheck) {
        throwIfAborted(stop.signal, "write");
        if (!equal(hash, (await this.encrypt(n, key)).hash)) throw new StartAgain("differs", upload);
        checked++;
        if (!sending) reportCheck();
      }
    };
    try {
      await Promise.all([orStop(sendMissing()), orStop(checkStored())]);
    } finally {
      unlink();
    }
    if (failure) throw (failure as { error: unknown }).error;
    return key;
  }

  /** Encrypt a small file with a key of its own, store it as one blob, and build its CID. */
  private async storeAsOne(bytes: Uint8Array): Promise<Omit<UploadedFile, "fileSize" | "pieces">> {
    const plain = new Blob([bytes as BlobPart]);
    const layout = layoutOf(bytes.length);
    const encryptionKey = this.newKey();
    const encrypted = await encryptChunks(this.api.crypto, plain, encryptionKey, layout, 0, layout.chunks);
    const hash = await hashOf(plain);
    await sendAll([0], (_n, signal) => this.uploadBlob(encrypted.blob, encrypted.hash, signal), this.send);
    return {
      cid: buildEncryptedCid({ hash: encrypted.hash, key: encryptionKey, padding: layout.padding, plainHash: hash, plainSize: bytes.length }),
      hash,
      size: bytes.length,
      encryptionKey,
      encryptedBlobHash: encrypted.hash,
      padding: layout.padding,
    };
  }

  private async uploadBlob(blob: Blob, hash: Uint8Array, signal: AbortSignal): Promise<void> {
    throwIfAborted(signal, "write");
    await this.api.uploadBlob(blob, { signal, cache: false, timeoutMs: this.send.timeoutMs, maxAttempts: 1, hash, portal: this.portal });
  }

  /** All pieces go to one portal, or a reader that knows only one would miss some. */
  private async choosePortal(): Promise<void> {
    // Waits like a request if the portal accounts cannot be read at the moment.
    await sendAll([0], async () => {
      const hosts = this.hosts();
      this.portal = hosts.find((h) => portalCooldownRemaining(h, "upload") <= 0) ?? hosts[0];
    }, this.send);
  }

  private hosts(): string[] {
    return this.api.uploadHosts?.() ?? [];
  }

  private newKey(): Uint8Array {
    return this.api.crypto.generateSecureRandomBytes(32);
  }

  private encrypt(n: number, key: Uint8Array) {
    const from = n * this.chunksPerPiece;
    return reading(encryptChunks(this.api.crypto, this.file, key, this.layout, from, from + this.chunksOf(n)));
  }

  private chunksOf(n: number): number {
    return Math.min(this.chunksPerPiece, this.layout.chunks - n * this.chunksPerPiece);
  }

  private plainSize(n: number): number {
    const size = this.chunksPerPiece * CHUNK_SIZE;
    return Math.min(size, this.layout.size - n * size);
  }

  private report(state: UploadFileProgress["state"], more: Partial<UploadFileProgress> = {}): void {
    let uploadedBytes = this.totalPieces === 1 && this.stored.size === 1 ? this.layout.size : 0;
    if (this.totalPieces > 1) for (const n of this.stored.keys()) uploadedBytes += this.plainSize(n);
    try {
      this.o.onProgress?.({
        state,
        ...more,
        uploadedBytes,
        totalBytes: this.layout.size,
        uploadedPieces: this.stored.size,
        totalPieces: this.totalPieces,
      });
    } catch {
      // The upload does not depend on what the app does with the news.
    }
  }
}
