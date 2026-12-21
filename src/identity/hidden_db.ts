import { bytesToUtf8, utf8ToBytes } from "@noble/ciphers/utils";
import { S5APIInterface } from "../api/s5.js";
import { decryptMutableBytes, encryptMutableBytes } from "../encryption/mutable.js";
import { BlobIdentifier } from "../identifier/blob.js";
import { createRegistryEntry } from "../registry/entry.js";
import { deriveHashInt, deriveHashString } from "../util/derive_hash.js";
import { dbg, dbgError } from "../util/debug.js";
import { isS5RegistryUnavailableError } from "../node/errors.js";
import { S5HiddenDataUnavailableError, isS5BlobNotFoundError } from "./errors.js";

/** Options for a hidden-DB read. */
export interface HiddenReadOptions {
    /** Skip client caches and ask the network now (repairs). */
    bypassCache?: boolean;
    /** Re-reads of an empty registry answer before concluding "absent" (default 2). */
    absenceConfirmations?: number;
    /** Delay unit between those re-reads (default 150 ms; n-th waits n × this). */
    absenceConfirmDelayMs?: number;
}

interface HiddenRawDataResponse {
    data?: Uint8Array;
    revision: number;
    cid?: BlobIdentifier;
}

export interface HiddenJSONResponse {
    data?: any;
    revision: number;
    cid?: BlobIdentifier;
}

const pathKeyDerivationTweak = 1;
const writeKeyDerivationTweak = 2;
const encryptionKeyDerivationTweak = 3;

abstract class HiddenDBProvider {
    abstract setRawData(
        path: string,
        data: Uint8Array,
        revision: number,
    ): Promise<void>;

    abstract getRawData(
        path: string,
        opts?: HiddenReadOptions,
    ): Promise<HiddenRawDataResponse>;

    abstract setJSON(
        path: string,
        data: any,
        revision: number
    ): Promise<void>;

    abstract getJSON(
        path: string,
        opts?: HiddenReadOptions,
    ): Promise<HiddenJSONResponse>;
}

export class TrustedHiddenDBProvider extends HiddenDBProvider {
    private hiddenRootKey: Uint8Array;
    private api: S5APIInterface;
    private cidMap: Map<string, BlobIdentifier> = new Map();

    constructor(hiddenRootKey: Uint8Array, api: S5APIInterface) {
        super();
        this.hiddenRootKey = hiddenRootKey;
        this.api = api;
    }

    async getRawData(path: string, opts?: HiddenReadOptions): Promise<HiddenRawDataResponse> {
        dbg('HIDDEN_DB', 'getRawData', 'ENTER', { path });
        const pathKey = this.derivePathKeyForPath(path);

        const res = await this.getHiddenRawDataImplementation(
            pathKey,
            opts,
        );
        dbg('HIDDEN_DB', 'getRawData', 'Got result', {
            hasData: !!res.data,
            revision: res.revision,
            hasCid: !!res.cid
        });

        if (res.cid) {
            this.cidMap.set(path, res.cid);
        }

        return res;
    }

    async setRawData(
        path: string,
        data: Uint8Array,
        revision: number
    ): Promise<void> {
        dbg('HIDDEN_DB', 'setRawData', 'ENTER', { path, dataLength: data.length, revision });
        const pathKey = this.derivePathKeyForPath(path);
        dbg('HIDDEN_DB', 'setRawData', 'Calling setHiddenRawDataImplementation...');
        const newCID = await this.setHiddenRawDataImplementation(
            pathKey,
            data,
            revision,
        );
        dbg('HIDDEN_DB', 'setRawData', 'Data saved', { cidHash: newCID.hash });

        if (this.cidMap.has(path)) {
            await this.api.unpinHash(this.cidMap.get(path)!.hash);
        }
        this.cidMap.set(path, newCID);
        dbg('HIDDEN_DB', 'setRawData', 'SUCCESS');
    }

    private derivePathKeyForPath(path: string): Uint8Array {
        const pathSegments = path
            .split('/')
            .map(e => e.trim())
            .filter(element => element.length > 0);

        const key = this.deriveKeyForPathSegments(pathSegments);
        return deriveHashInt(
            key,
            pathKeyDerivationTweak,
            this.api.crypto
        );
    }

    deriveKeyForPathSegments(pathSegments: string[]): Uint8Array {
        if (pathSegments.length === 0) {
            return this.hiddenRootKey;
        }

        const parentKey = this.deriveKeyForPathSegments(
            pathSegments.slice(0, pathSegments.length - 1)
        );

        return deriveHashString(
            parentKey,
            utf8ToBytes(pathSegments[pathSegments.length - 1]),
            this.api.crypto,
        );
    }

    async getJSON(path: string, opts?: HiddenReadOptions): Promise<HiddenJSONResponse> {
        dbg('HIDDEN_DB', 'getJSON', 'ENTER', { path });
        const res = await this.getRawData(path, opts);

        if (!res.data) {
            dbg('HIDDEN_DB', 'getJSON', 'No data found', { revision: res.revision });
            return { cid: res.cid, revision: res.revision };
        }

        const parsed = JSON.parse(bytesToUtf8(res.data));
        dbg('HIDDEN_DB', 'getJSON', 'SUCCESS', { revision: res.revision, hasData: true });
        return {
            data: parsed,
            revision: res.revision,
            cid: res.cid
        };
    }

    async setJSON(
        path: string,
        data: any,
        revision: number
    ): Promise<void> {
        dbg('HIDDEN_DB', 'setJSON', 'ENTER', { path, revision });
        return this.setRawData(
            path,
            utf8ToBytes(JSON.stringify(data)),
            revision,
        );
    }
    async setHiddenRawDataImplementation(

        pathKey: Uint8Array,
        data: Uint8Array,
        revision: number,
    ): Promise<BlobIdentifier> {
        dbg('HIDDEN_DB', 'setHiddenRawDataImpl', 'ENTER', { dataLength: data.length, revision });

        const encryptionKey = deriveHashInt(
            pathKey,
            encryptionKeyDerivationTweak,
            this.api.crypto,
        );

        dbg('HIDDEN_DB', 'setHiddenRawDataImpl', 'Encrypting...');
        const cipherText = await encryptMutableBytes(
            data,
            encryptionKey,
            this.api.crypto,
        );

        dbg('UPLOAD', 'setHiddenRawDataImpl', 'Uploading encrypted blob...');
        const cid = await this.api.uploadBlob(new Blob([cipherText as BlobPart]));
        dbg('UPLOAD', 'setHiddenRawDataImpl', 'Upload complete', { cidHash: cid.hash });

        const writeKey = deriveHashInt(
            pathKey,
            writeKeyDerivationTweak,
            this.api.crypto
        );

        const keyPair = await this.api.crypto.newKeyPairEd25519(writeKey);

        dbg('REGISTRY', 'setHiddenRawDataImpl', 'Creating registry entry', {
            revision,
            publicKey: keyPair.publicKey
        });
        const sre = await createRegistryEntry(
            keyPair,
            cid.hash,
            revision,
            this.api.crypto,
        );

        dbg('REGISTRY', 'setHiddenRawDataImpl', 'Setting registry entry...');
        await this.api.registrySet(sre);
        dbg('HIDDEN_DB', 'setHiddenRawDataImpl', 'SUCCESS');
        return cid;
    }

    /**
     * Read one hidden-DB record. Three outcomes (beta.57):
     * - data;
     * - `{ revision: -1 }` — **absent**: no registry entry, a peer was asked, and the empty answer
     *   held through `absenceConfirmations` re-reads (the protocol has no negative reply, so one
     *   silent answer is not proof);
     * - throws `S5HiddenDataUnavailableError` — **unavailable**: no peer could be asked, or the
     *   entry exists but its blob could not be fetched. This used to return the revision without
     *   data, which callers read as "no accounts" — registering a new portal account and
     *   overwriting the real record.
     */
    async getHiddenRawDataImplementation(
        pathKey: Uint8Array,
        opts?: HiddenReadOptions,
    ): Promise<HiddenRawDataResponse> {
        dbg('HIDDEN_DB', 'getHiddenRawDataImpl', 'ENTER');

        const encryptionKey = deriveHashInt(
            pathKey,
            encryptionKeyDerivationTweak,
            this.api.crypto,
        );
        const writeKey = deriveHashInt(
            pathKey,
            writeKeyDerivationTweak,
            this.api.crypto,
        );
        const keyPair = await this.api.crypto.newKeyPairEd25519(writeKey);

        dbg('REGISTRY', 'getHiddenRawDataImpl', 'Fetching registry entry...', { publicKey: keyPair.publicKey });
        const readEntry = async () => {
            try {
                return await this.api.registryGet(keyPair.publicKey, { requireAnswer: true });
            } catch (e) {
                if (isS5RegistryUnavailableError(e)) {
                    throw new S5HiddenDataUnavailableError({ revision: undefined, cause: e });
                }
                throw e;
            }
        };
        let sre = await readEntry();
        const confirmations = opts?.absenceConfirmations ?? 2;
        const confirmDelay = opts?.absenceConfirmDelayMs ?? 150;
        for (let n = 1; sre === undefined && n <= confirmations; n++) {
            await new Promise(r => setTimeout(r, confirmDelay * n));
            sre = await readEntry();
        }
        if (sre === undefined) {
            dbg('HIDDEN_DB', 'getHiddenRawDataImpl', 'No registry entry (confirmed) - absent');
            return { revision: -1 };
        }
        dbg('REGISTRY', 'getHiddenRawDataImpl', 'Got registry entry', { revision: sre.revision });

        // A copy: the download path rewrites the multihash byte in place.
        const hash = sre.data.slice(0, 33);

        let bytes: Uint8Array;
        try {
            dbg('DOWNLOAD', 'getHiddenRawDataImpl', 'Downloading blob...', { hash });
            bytes = await this.api.downloadBlobAsBytes(hash, opts?.bypassCache ? { bypassCache: true } : undefined);
            dbg('DOWNLOAD', 'getHiddenRawDataImpl', 'Download complete', { byteLength: bytes.length });
        } catch (error: any) {
            // The record EXISTS (it has a registry entry) but cannot be read right now. Never
            // report that as "no data": callers would treat the record as empty and overwrite it.
            dbgError('DOWNLOAD', 'getHiddenRawDataImpl', 'Download failed', error);
            throw new S5HiddenDataUnavailableError({
                revision: sre.revision,
                cause: error,
                notFound: isS5BlobNotFoundError(error),
                retryAfterMs: error?.retryAfterMs,
            });
        }

        dbg('HIDDEN_DB', 'getHiddenRawDataImpl', 'Decrypting...');
        const plaintext = await decryptMutableBytes(
            bytes,
            encryptionKey,
            this.api.crypto,
        );

        dbg('HIDDEN_DB', 'getHiddenRawDataImpl', 'SUCCESS', {
            dataLength: plaintext.length,
            revision: sre.revision
        });
        return {
            data: plaintext,
            cid: new BlobIdentifier(hash, 0),
            revision: sre.revision,
        };
    }

}
