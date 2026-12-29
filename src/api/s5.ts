///
/// This implementation follows the S5 v1 spec at https://docs.sfive.net/spec/api-interface.html
///

import { BlobIdentifier } from "../identifier/blob.js";
import { RegistryEntry } from "../registry/entry.js";
import { StreamMessage } from "../stream/message.js";
import { CryptoImplementation } from "./crypto.js";

/** Options of `uploadBlob`. An implementation may ignore all but `signal`. */
export interface UploadBlobOptions {
    /** Caller cancellation: stops the request in flight (rejects with `S5AbortError`). */
    signal?: AbortSignal;
    /** `false`: do not keep the content in memory after the upload (default: kept for 5 minutes). */
    cache?: boolean;
    /** Time limit of one request, from sending to the portal's answer (default 120000 ms). */
    timeoutMs?: number;
    /** Requests per portal in this call (default: `maxAttemptsPerPortal` of the retry options). */
    maxAttempts?: number;
    /** BLAKE3 of the blob (32 bytes), if the caller has it already. */
    hash?: Uint8Array;
    /** Send it to this portal only (a host as in `uploadHosts()`), not to the first that takes it. */
    portal?: string;
}

/** Options of `downloadBlobAsBytes`. */
export interface DownloadBlobOptions {
    /** Skip any client-side cache (hits and misses) and ask the network now. */
    bypassCache?: boolean;
    /** `false`: like `bypassCache`, and keep nothing either. */
    cache?: boolean;
    signal?: AbortSignal;
    /** Time limit for the content of one source, once it has answered (default 60000 ms for peers, 120000 for portals). */
    timeoutMs?: number;
    /** Time a peer has to begin its answer (default 3000 ms). Portals always have 15000 ms. */
    headersTimeoutMs?: number;
}

/**
 * Records kept on this device only, for the signed-in identity: other identities neither find them nor
 * can read what is sealed.
 */
export interface LocalRecords {
    get(name: string): Promise<Uint8Array | undefined>;
    /**
     * Write if `allowed(what is there)`, in one step no other tab can come between. Answers once it is on
     * the disk, where the store can do that.
     */
    putIf(name: string, value: Uint8Array, allowed: (there: Uint8Array | undefined) => boolean): Promise<boolean>;
    delete(name: string): Promise<void>;
    seal(content: Uint8Array): Promise<Uint8Array>;
    unseal(sealed: Uint8Array): Promise<Uint8Array>;
    /** A name made of `text` that does not reveal it. */
    hide(text: string): string;
    randomId(): string;
}

export interface S5APIInterface {
    /// Blocks until the S5 API is initialized and ready to be used
    ensureInitialized(): Promise<void>;

    /// Upload a blob
    ///
    /// Returns the Blob Identifier of the uploaded raw blob or file
    ///
    /// One request: portals refuse blobs of more than 32 MiB (see `FS5.uploadFileEncrypted`)
    uploadBlob(blob: Blob, opts?: UploadBlobOptions): Promise<BlobIdentifier>;

    /// Downloads a full file blob to memory, you should only use this if they are smaller than 1 MB
    downloadBlobAsBytes(hash: Uint8Array, opts?: DownloadBlobOptions): Promise<Uint8Array>;

    /// Hosts of the portals uploads go to, in the order they are tried (optional)
    /// Throws what `uploadBlob` throws if there is none
    uploadHosts?(): string[];

    /// Records on this device; undefined if the storage cannot keep them safely (optional)
    readonly localRecords?: LocalRecords;

    pinHash(hash: Uint8Array): Promise<void>;
    unpinHash(hash: Uint8Array): Promise<void>;

    /// Read a registry entry. `requireAnswer`: reject with a retryable
    /// `S5RegistryUnavailableError` (instead of resolving `undefined`) when there is no
    /// local entry and no connected peer could be asked — the one case where `undefined`
    /// would be a guess rather than the protocol's "absent" (it has no negative reply).
    registryGet(pk: Uint8Array, opts?: { requireAnswer?: boolean }): Promise<RegistryEntry | undefined>;
    registryListen(pk: Uint8Array): AsyncIterator<RegistryEntry>;
    registrySet(entry: RegistryEntry): Promise<void>;

    streamSubscribe(
        pk: Uint8Array,
        afterTimestamp?: number,
        beforeTimestamp?: number,
    ): AsyncIterator<StreamMessage>;
    streamPublish(msg: StreamMessage): Promise<void>;

    get crypto(): CryptoImplementation;
}