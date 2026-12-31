/**
 * What FS5 sees instead of the S5 network (D1, D5.4). `FS5` runs unmodified on top of it. Everything it
 * writes goes to this device; nothing here waits for the network except to read what is not here.
 */
import type { CryptoImplementation } from "../api/crypto.js";
import type { DownloadBlobOptions, S5APIInterface } from "../api/s5.js";
import { BlobIdentifier } from "../identifier/blob.js";
import { S5RegistryUnavailableError } from "../node/errors.js";
import type { RegistryEntry } from "../registry/entry.js";
import type { StreamMessage } from "../stream/message.js";
import { isConstant, type Blobs } from "./blobs.js";
import { S5IndexdUnsupportedError } from "./errors.js";
import type { Folders, Tab } from "./folders.js";
import { copyEntry, blobOf, hex, unhex } from "./records.js";
import type { Sync } from "./sync.js";

const MULTIHASH_BLAKE3 = 0x1e;

export class IndexdAPI implements S5APIInterface {
  constructor(private readonly folders: Folders, private readonly blobs: Blobs, private readonly sync: Sync, private readonly tab: Tab, readonly crypto: CryptoImplementation) {}

  async ensureInitialized(): Promise<void> {}

  /** Keeps the blob on this device, for the save that is under way. */
  async uploadBlob(blob: Blob): Promise<BlobIdentifier> {
    const hash = await this.blobs.keep(new Uint8Array(await blob.arrayBuffer()));
    return new BlobIdentifier(new Uint8Array([MULTIHASH_BLAKE3, ...unhex(hash)]), blob.size);
  }

  async downloadBlobAsBytes(hash: Uint8Array, opts: DownloadBlobOptions = {}): Promise<Uint8Array> {
    const h = hex(hash.subarray(hash.length - 32));
    const bytes = await this.blobs.read(h, { signal: opts.signal, bypassLocal: opts.bypassCache });
    const { fetched } = this.tab;
    fetched.delete(h);
    fetched.set(h, this.blobs.env.now());
    if (fetched.size > 10_000) for (const old of fetched.keys()) { fetched.delete(old); break; }
    return bytes;
  }

  /**
   * The version of a folder this device shows. "There is none" is answered only when it is certain, with
   * one exception (D5.10): for the folder FS5 is creating at this moment, which is then checked before
   * it is uploaded.
   */
  async registryGet(pk: Uint8Array): Promise<RegistryEntry | undefined> {
    const id = hex(pk);
    const creating = this.tab.creating.has(id);
    const { st, entry } = await this.folders.view(this.blobs.state, id);
    if (entry) {
      // A folder that was removed long ago and is created again: its contents may be out of reach.
      if (creating && !st && !isConstant(blobOf(entry.entry))) {
        try { await this.blobs.read(blobOf(entry.entry)); } catch { this.tab.unproven.add(id); return undefined; }
      }
      this.tab.unproven.delete(id);
      this.tab.hand(id, entry.entry.revision, hex(entry.bytes));
      return copyEntry(entry.entry);
    }
    if (this.sync.settled) { this.tab.unproven.delete(id); return undefined; }
    if (creating) { this.tab.unproven.add(id); return undefined; }
    this.sync.settleInBackground();
    throw new S5RegistryUnavailableError("Whether this folder exists cannot be told until the list of what is stored is complete. Try again in a few seconds.", { publicKey: id });
  }
  registrySet(entry: RegistryEntry): Promise<void> { return this.folders.save(entry); }

  /** Deleting is the business of cleanup: a content may be used in places the caller cannot see (D8.7). */
  async unpinHash(): Promise<void> {}
  async pinHash(hash: Uint8Array): Promise<void> { await this.blobs.read(hex(hash.subarray(hash.length - 32))); }

  registryListen(): AsyncIterator<RegistryEntry> { throw new S5IndexdUnsupportedError("registryListen"); }
  streamSubscribe(): AsyncIterator<StreamMessage> { throw new S5IndexdUnsupportedError("streamSubscribe"); }
  async streamPublish(): Promise<void> { throw new S5IndexdUnsupportedError("streamPublish"); }
}
