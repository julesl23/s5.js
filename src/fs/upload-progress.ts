/**
 * What is remembered on this device about the upload of a large file, so that it can go on after the
 * browser was closed (beta.59).
 *
 * A header holds the film's key and an upload id; every piece has a record with the hash of its
 * encrypted content, written BEFORE it is sent (a claim) and marked once the portal has it.
 *
 * The one rule that matters: a piece number must never be sent with two contents under one key, or
 * whoever has both can work out the content. It holds also between tabs, crashes and failing storage because
 *  - a claim is written only if there is none, and a different one that is there forbids sending;
 *  - claims are removed only after the header has been seen to be gone, and an id never comes back;
 *  - after writing a claim the header is read again. If it is still there, no claim made under it can
 *    have been removed before, so none was overlooked. If not, nothing is sent.
 */
import { bytesToHex, bytesToUtf8, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";
import type { LocalRecords } from "../api/s5.js";

const HEADER_VERSION = 1;
const CLAIMED = 0;
const STORED = 1;
/** Piece records read or removed at the same time. */
const BATCH = 64;

export interface UploadHeader {
  /** Random; part of the names of the piece records. */
  id: string;
  key: Uint8Array;
  chunksPerPiece: number;
  portal?: string;
}

export interface OpenedUpload extends UploadHeader {
  /** Hashes of the pieces the portal has, by number. */
  stored: Map<number, Uint8Array>;
  /** The header as it is in the store: different bytes = a different upload. */
  sealed: Uint8Array;
}

const equal = (a: Uint8Array, b: Uint8Array | undefined) =>
  b !== undefined && a.length === b.length && a.every((x, i) => x === b[i]);

/** Only a `File` can be recognised after a restart: by name, size and date. */
export function fileIdentity(file: Blob): string | undefined {
  const { name, lastModified } = file as File;
  if (typeof name !== "string" || typeof lastModified !== "number") return undefined;
  return JSON.stringify([name, file.size, lastModified]);
}

export class UploadProgress {
  private readonly headerName: string;

  constructor(private readonly records: LocalRecords, fileId: string, private readonly chunks: number) {
    this.headerName = `upload_${records.hide(fileId)}`;
  }

  /**
   * The upload of this file that is under way, or a new one if there is none that `fits`. Of two
   * tabs that start together, the second gets the upload of the first.
   *
   * Rejects if the store cannot be read: hours of upload may be in it. `undefined`: there is none, and
   * a new one cannot be saved on this device.
   */
  async open(fits: (h: UploadHeader) => boolean, create: () => Omit<UploadHeader, "id">): Promise<OpenedUpload | undefined> {
    for (let i = 0; i < 5; i++) {
      const sealed = await this.records.get(this.headerName);
      const header = sealed && (await this.read(sealed));
      if (sealed && header && fits(header)) return { ...header, sealed, stored: await this.readStored(header) };
      try {
        if (sealed) await this.forget();
        const created = await this.create({ id: this.records.randomId(), ...create() });
        if (created) return created;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /** Write a header, only if there is none. */
  private async create(header: UploadHeader): Promise<OpenedUpload | undefined> {
    const sealed = await this.records.seal(utf8ToBytes(JSON.stringify({ v: HEADER_VERSION, ...header, key: bytesToHex(header.key) })));
    const written = await this.records.putIf(this.headerName, sealed, (there) => there === undefined);
    return written ? { ...header, sealed, stored: new Map() } : undefined;
  }

  /**
   * Reserve piece `n` for the content with this hash. Only after `"ours"` may it be sent.
   * `"differs"`: the number belongs to another content. `"gone"`: the upload was forgotten meanwhile.
   */
  async claim(upload: OpenedUpload, n: number, hash: Uint8Array): Promise<"ours" | "differs" | "gone"> {
    let there: Uint8Array | undefined;
    await this.records.putIf(pieceName(upload.id, n), record(CLAIMED, hash), (existing) => {
      there = existing;
      return existing === undefined;
    });
    if (!equal(upload.sealed, await this.records.get(this.headerName))) return "gone";
    return there === undefined || equal(hash, there.subarray(1)) ? "ours" : "differs";
  }

  /** Remember that the portal has piece `n`. Writes nothing if the upload was forgotten meanwhile. */
  async markStored(upload: OpenedUpload, n: number, hash: Uint8Array): Promise<void> {
    await this.records.putIf(pieceName(upload.id, n), record(STORED, hash), (there) => there !== undefined && equal(hash, there.subarray(1)));
  }

  /** Forget the upload of this file, or only `upload` if another one has taken its place. */
  async forget(upload?: OpenedUpload): Promise<void> {
    const sealed = await this.records.get(this.headerName);
    const header = upload ?? (sealed && (await this.read(sealed)));
    if (sealed && (!upload || equal(upload.sealed, sealed))) {
      await this.records.delete(this.headerName);
      if (equal(sealed, await this.records.get(this.headerName))) {
        throw new Error("The saved progress of this upload cannot be removed");
      }
    }
    if (!header) return;
    await this.eachPiece(header, (name) => this.records.delete(name));
  }

  private async read(sealed: Uint8Array): Promise<UploadHeader | undefined> {
    try {
      const h = JSON.parse(bytesToUtf8(await this.records.unseal(sealed)));
      if (h.v !== HEADER_VERSION || !Number.isSafeInteger(h.chunksPerPiece) || h.chunksPerPiece < 1) return undefined;
      const key = hexToBytes(h.key);
      return key.length === 32 && typeof h.id === "string" ? { id: h.id, key, chunksPerPiece: h.chunksPerPiece, portal: h.portal } : undefined;
    } catch {
      return undefined;
    }
  }

  private async readStored(header: UploadHeader): Promise<Map<number, Uint8Array>> {
    const found = new Map<number, Uint8Array>();
    await this.eachPiece(header, async (name, n) => {
      const r = await this.records.get(name);
      if (r?.length === 33 && r[0] === STORED) found.set(n, r.slice(1));
    });
    return new Map([...found].sort(([a], [b]) => a - b));
  }

  private async eachPiece(h: UploadHeader, run: (name: string, n: number) => Promise<void>): Promise<void> {
    const pieces = Math.ceil(this.chunks / h.chunksPerPiece);
    for (let from = 0; from < pieces; from += BATCH) {
      const numbers = Array.from({ length: Math.min(BATCH, pieces - from) }, (_, i) => from + i);
      await Promise.all(numbers.map((n) => run(pieceName(h.id, n), n)));
    }
  }
}

const pieceName = (id: string, n: number) => `upload_${id}/${n}`;
const record = (state: number, hash: Uint8Array) => new Uint8Array([state, ...hash]);
