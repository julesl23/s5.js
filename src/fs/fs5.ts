import { base32 } from "multiformats/bases/base32";
import { S5APIInterface } from "../api/s5.js";
import { mkeyEd25519, MULTIHASH_BLAKE3 } from "../constants.js";
import { dbg, dbgError, debug } from "../util/debug.js";
import {
  decryptMutableBytes,
  encryptMutableBytes,
} from "../encryption/mutable.js";
import Multibase from "../identifier/multibase.js";
import { S5UserIdentity } from "../identity/identity.js";
import { createRegistryEntry, RegistryEntry } from "../registry/entry.js";
import { base64UrlNoPaddingEncode } from "../util/base64.js";
import { deriveHashInt, deriveHashString } from "../util/derive_hash.js";
import { DirV1, FileRef, DirRef, DirLink } from "./dirv1/types.js";
import { DirV1Serialiser, MAGIC_LARGE_FOLDER, MAGIC_SMALL_FOLDER } from "./dirv1/serialisation.js";
import {
  S5DirectoryLoadError,
  S5FileKeyLostError,
  S5FolderFormatError,
  S5InvalidPathError,
  isS5FolderFormatError,
  as404DirLoadError,
  isS5DirectoryLoadError,
  type RepairResult,
  blobFailureToDirLoadError,
} from "./errors.js";
import { concatBytes, bytesToHex } from "@noble/hashes/utils";
import { encodeLittleEndian } from "../util/little_endian.js";
import { encryptChunks, layoutOf } from "./encrypted-file.js";
import { forgetUpload, uploadFileEncrypted, type UploadFileOptions, type UploadedFile } from "./large-upload.js";
import { openFileEncrypted, type EncryptedFile, type OpenFileOptions } from "./large-download.js";
import {
  PutOptions,
  ListResult,
  GetOptions,
  ListOptions,
  CursorData,
} from "./dirv1/types.js";
import { encodeS5, decodeS5 } from "./dirv1/cbor-config.js";
import { base64UrlNoPaddingDecode } from "../util/base64.js";
import { FolderEntries, isLargeFolder, isLinkLost } from "./large-folder.js";
import { isStorable } from "./names.js";
import type { TreeBlobs } from "./hamt/types.js";
import { formatCID } from "./cid-utils.js";
import { AsyncMutex } from "../util/async-mutex.js";
import { isS5RegistryUnavailableError } from "../node/errors.js";

/**
 * Cross-identity public reads are best-effort and read-only (no orphan risk), so they keep
 * their "`undefined` when it cannot be read" contract when no peer could be asked (beta.56).
 */
function isRegistryUnavailableLoad(e: unknown): boolean {
  return isS5DirectoryLoadError(e) && e.reason === "registry-unavailable";
}

/**
 * The registry key (multicodec-prefixed) a directory link points at — the one mapping used by
 * path resolution (`getKeySet`) and by delete inside a sharded parent.
 */
function linkPublicKey(link: DirLink): Uint8Array {
  if (link.type === "mutable_registry_ed25519") {
    if (!link.publicKey) {
      throw new Error("Missing public key for mutable registry link");
    }
    return concatBytes(new Uint8Array([mkeyEd25519]), link.publicKey);
  }
  if (link.type === "fixed_hash_blake3") {
    if (!link.hash) {
      throw new Error("Missing hash for fixed hash link");
    }
    // For fixed hash links, we don't have a public key
    return new Uint8Array([mhashBlake3Default, ...link.hash]);
  }
  throw new Error(`Unsupported directory link type: ${(link as { type?: unknown }).type}`);
}

/**
 * The path in an `fs5://` address: the text behind the host exactly as it was given, `""` for the
 * root. It must never be parsed as a URL. That turned `my notes` into `my%20notes`, cut `what?`
 * and `a#b` down to the path of a DIFFERENT folder, and followed `home/..` into the root.
 */
function pathOfUri(uri: string): string {
  const slash = uri.indexOf("/", uri.indexOf("://") + 3);
  return slash < 0 ? "" : uri.slice(slash).replace(/^\/+/, "");
}

/** Nothing new may be called `.` or `..`. What beta.57 created under such a name stays usable. */
const isDotName = (name: string): boolean => name === "." || name === "..";
function refuseDotName(name: string): void {
  if (isDotName(name)) throw new S5InvalidPathError(name);
}

/** Marker on `getKeySet`'s "not linked by its parent" errors (the message is unchanged). */
const PATH_NOT_FOUND = "S5_PATH_NOT_FOUND";

/**
 * `getKeySet`'s certain-absence error. The message is kept byte-for-byte (consumers parse
 * `Directory "…" does not exist`); the `code` is what FS5 itself tests, so an unrelated error
 * that merely mentions "does not exist" can never make a write create directories.
 */
function pathNotFound(message: string): Error {
  return Object.assign(new Error(message), { code: PATH_NOT_FOUND });
}

/** Did key-set resolution fail because a directory on the path is not linked by its parent? */
function isPathResolutionMiss(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === PATH_NOT_FOUND;
}

/** The content of a file as `get` returns it: bytes as they are, or what they decode to. */
function decodeContent(data: Uint8Array, mediaType?: string): any {
  // Check if this is binary data based on media type
  const isBinaryType =
    mediaType &&
    (mediaType === "application/octet-stream" ||
      mediaType.startsWith("image/") ||
      mediaType.startsWith("audio/") ||
      mediaType.startsWith("video/") ||
      mediaType === "application/zip" ||
      mediaType === "application/gzip" ||
      mediaType === "application/x-tar" ||
      mediaType === "application/x-7z-compressed" ||
      mediaType === "application/pdf" ||
      mediaType === "application/x-msdownload");

  // If it's marked as binary, return as-is
  if (isBinaryType) {
    return data;
  }

  // Try to decode the data
  try {
    // First try CBOR
    const decoded = decodeS5(data);
    // Convert Map to plain object if needed
    return mapToObject(decoded);
  } catch {
    // If CBOR fails, try JSON
    try {
      const text = new TextDecoder().decode(data);
      return JSON.parse(text);
    } catch {
      // If JSON fails, check if it's valid UTF-8 text
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
        // Additional check: if the text contains control characters (except tab/newline), treat as binary
        let hasControlChars = false;
        for (let i = 0; i < text.length; i++) {
          const code = text.charCodeAt(i);
          if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
            hasControlChars = true;
            break;
          }
        }

        if (hasControlChars) {
          return data; // Return as binary
        }

        return text;
      } catch {
        // Otherwise return as binary
        return data;
      }
    }
  }
}

/**
 * Empty = no inline files, no inline dirs, and NOT sharded. A sharded directory's inline maps
 * are always empty (its entries live in the HAMT), so ignoring sharding made a 1000+ entry
 * directory look empty — deletable, and overwritable by `_createDirectory`. Any sharding
 * header counts, whatever shape it decoded to. (`_isEmptyForDelete` looks closer.)
 */
function isDirectoryEmpty(d: DirV1): boolean {
  return d.files.size === 0 && d.dirs.size === 0 && !d.header?.sharding;
}

/**
 * Did beta.57 or earlier drop the details of this entry of a LARGE folder? Every ordinary save
 * stores a time, so an entry without one can only have lost it.
 */
function detailsLost(ref: FileRef | DirRef): boolean {
  return "link" in ref ? ref.ts_seconds === undefined : ref.timestamp === undefined && ref.media_type === undefined;
}

/**
 * Is stored content of this length the encrypted form of a file of `size` bytes? Encryption adds
 * exactly 16 bytes for each 256 KiB begun. This is all that is left to tell an encrypted file that
 * lost its key from a plain one, so it is asked only about entries that have lost their details.
 */
function hasEncryptedLength(stored: number, size: number): boolean {
  return size > 0 && stored === size + 16 * Math.ceil(size / 262144);
}

/** A deep copy: what is cached here must not change when an app changes what it was given. */
function copyOf<T>(value: T): T {
  if (value instanceof Uint8Array) return new Uint8Array(value) as T;
  if (Array.isArray(value)) return value.map(copyOf) as T;
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, copyOf(v)])) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copyOf(v)])) as T;
  }
  return value;
}

/** Decoded large folders are kept for reading up to this many entries in total. */
const OPEN_FOLDERS_MAX_ENTRIES = 50_000;

/** Identity of a directory's registry entry, for "did this directory change?" checks. */
function entryFingerprint(entry: RegistryEntry | undefined): string {
  return entry === undefined ? "none" : `${entry.revision}:${bytesToHex(entry.data)}`;
}

// Media type mappings
const MEDIA_TYPE_MAP: Record<string, string> = {
  // Images
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",

  // Documents
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",

  // Text
  txt: "text/plain",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "application/javascript",
  mjs: "application/javascript",
  json: "application/json",
  xml: "application/xml",
  md: "text/markdown",

  // Media
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  avi: "video/x-msvideo",
  wav: "audio/wav",
  ogg: "audio/ogg",

  // Archives
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  "7z": "application/x-7z-compressed",

  // Other
  bin: "application/octet-stream",
  exe: "application/x-msdownload",
  csv: "text/csv",
  yaml: "text/yaml",
  yml: "text/yaml",
};

const mhashBlake3 = 0x1e;
const mhashBlake3Default = 0x1f;

/** Directory-blob cache bounds (see `FS5._dirBlobCache`). */
const DIR_BLOB_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const DIR_BLOB_CACHE_MAX_ENTRY_BYTES = 1024 * 1024;

const CID_TYPE_FS5_DIRECTORY = 0x5d;
const CID_TYPE_ENCRYPTED_MUTABLE = 0x5e;

const ENCRYPTION_ALGORITHM_XCHACHA20POLY1305 = 0xa6;

type DirectoryTransactionFunction = (
  dir: DirV1,
  writeKey: Uint8Array
) => Promise<DirV1 | undefined>;

// Helper function to get media type from file extension
function getMediaTypeFromExtension(filename: string): string | undefined {
  const lastDot = filename.lastIndexOf(".");
  if (lastDot === -1) return undefined;

  const ext = filename.substring(lastDot + 1).toLowerCase();
  return MEDIA_TYPE_MAP[ext];
}

// Helper function to normalize path
export function normalizePath(path: string): string {
  // Remove leading slashes
  path = path.replace(/^\/+/, "");
  // Replace multiple consecutive slashes with single slash
  path = path.replace(/\/+/g, "/");
  // Remove trailing slashes
  path = path.replace(/\/+$/, "");
  return path;
}

/**
 * Set a property that the object itself holds. Assigning to `__proto__` would instead replace the
 * object's prototype with what a stored file says.
 */
function setOwn(obj: any, key: any, value: any): void {
  if (key === "__proto__") Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

// Helper function to convert Map to plain object recursively
function mapToObject(value: any): any {
  if (value instanceof Map) {
    const obj: any = {};
    for (const [k, v] of value) {
      setOwn(obj, k, mapToObject(v));
    }
    return obj;
  } else if (Array.isArray(value)) {
    return value.map((v) => mapToObject(v));
  } else if (
    value &&
    typeof value === "object" &&
    !(value instanceof Uint8Array)
  ) {
    const obj: any = {};
    for (const k in value) {
      if (Object.prototype.hasOwnProperty.call(value, k)) {
        setOwn(obj, k, mapToObject(value[k]));
      }
    }
    return obj;
  }
  return value;
}

// Default time-to-live for cached directory metadata. Bounds how long another
// identity's write to a directory you've cached can go unseen; your own writes
// self-invalidate via per-key eviction. Configurable per FS5 instance.
const DIR_METADATA_CACHE_TTL_MS = 30000;

export class FS5 {
  readonly api: S5APIInterface;
  readonly identity?: S5UserIdentity;
  private readonly directoryLocks = new AsyncMutex();
  /**
   * Read-through cache for `_getDirectoryMetadata`, keyed by `bytesToHex(ks.publicKey)`.
   * Stores the in-flight Promise (not just the resolved value) so concurrent reads of
   * the same uncached directory share ONE network load. Only successful, real downloads
   * are cached (misses and synthetic-404 empty dirs evict themselves). See the doc
   * comment on `_getDirectoryMetadata` for the TTL stale-but-consistent property.
   */
  private readonly _dirMetaCache = new Map<
    string,
    {
      promise: Promise<{ directory: DirV1; entry?: RegistryEntry } | undefined>;
      expires: number;
      /** Registry-entry fingerprint once the load settled (undefined while in flight). */
      settled?: string;
    }
  >();
  private readonly _dirMetaTtlMs: number;

  /**
   * Directory blobs by content hash (beta.56). A blob is addressed by its hash, so an entry
   * here can never be stale — it lets a fresh read of an unchanged directory cost one
   * registry read and no download, which is what makes resolving every write fresh
   * affordable. In memory only, never persisted: it holds directory metadata. Bounded LRU.
   * Filled only by downloads (never by uploads). Bypassed by `repairDirectory`, whose
   * question is whether the NETWORK still has the blob.
   */
  private readonly _dirBlobCache = new Map<string, Uint8Array>();
  private _dirBlobCacheBytes = 0;
  /**
   * Large folders opened for READING, by the folder they were opened from. That key is complete:
   * all that is known about the entries follows from it, and a newer version of the folder is
   * another object. Never used for changes (`_entriesForChange`).
   */
  private readonly _openFolders = new Map<DirV1, { entries: Promise<FolderEntries>; count: number }>();
  /** Which folder a loaded `DirV1` is, so that failures inside its tree can name it. */
  private readonly _origins = new WeakMap<DirV1, { path?: string; publicKey: string; encrypted: boolean }>();
  private readonly _dirBlobDownloads = new Map<string, Promise<Uint8Array>>();

  constructor(
    api: S5APIInterface,
    identity?: S5UserIdentity,
    options?: { directoryCacheTtlMs?: number }
  ) {
    this.api = api;
    this.identity = identity;
    this._dirMetaTtlMs = options?.directoryCacheTtlMs ?? DIR_METADATA_CACHE_TTL_MS;
  }

  // Phase 2: Path-based API methods

  /**
   * Get data at the specified path
   * @param path Path to the file (e.g., "home/file.txt")
   * @returns The decoded data or undefined if not found
   */
  public async get(
    path: string,
    options?: GetOptions
  ): Promise<any | undefined> {
    return (await this._read(path, options))?.content;
  }

  /**
   * `get`, and whether the file is stored encrypted. Both come from the SAME entry: whoever saves the
   * content elsewhere (`copyDirectory`) must not learn it from a second look, because another tab
   * may have replaced the file in between.
   * @internal
   */
  async _read(
    path: string,
    options?: GetOptions
  ): Promise<{ content: any; encrypted: boolean; mediaType?: string } | undefined> {
    const startTime = performance.now();
    path = normalizePath(path);
    debug.fs5(' Path API: GET', {
      path: path,
      operation: 'read'
    });
    const segments = path.split("/").filter((s) => s);

    if (segments.length === 0) {
      return undefined; // Root directory doesn't have data
    }

    const fileName = segments[segments.length - 1];
    const dirPath = segments.slice(0, -1).join("/") || "";

    // Load the parent directory
    const dir = await this._loadDirectory(dirPath, { fresh: options?.fresh });
    if (!dir) {
      return undefined;
    }

    // Find the file (supports HAMT)
    const fileRef = await this._getFileFromDirectory(dir, fileName);
    if (!fileRef) {
      return undefined;
    }

    // In a large folder an entry may have lost what it said about the file.
    const incomplete = isLargeFolder(dir) && detailsLost(fileRef);
    const mediaType = fileRef.media_type ?? (incomplete ? getMediaTypeFromExtension(fileName) : undefined);

    // Check if file is encrypted
    let data: Uint8Array;
    const encrypted = !!fileRef.extra?.has('encryption');
    if (encrypted) {
      const encryptionMeta = fileRef.extra!.get('encryption');
      // encryptionMeta is a Map after CBOR deserialization
      const algorithm = encryptionMeta instanceof Map ? encryptionMeta.get('algorithm') : encryptionMeta?.algorithm;
      if (algorithm === 'xchacha20-poly1305') {
        // Convert array back to Uint8Array
        const keyData = encryptionMeta instanceof Map ? encryptionMeta.get('key') : encryptionMeta.key;
        const encryptionKey = new Uint8Array(keyData ?? []);
        if (encryptionKey.length !== 32) {
          throw new Error(`The file "${path}" is encrypted, but its entry holds no usable key`);
        }
        // Download and decrypt
        data = await this.downloadAndDecryptBlob(
          fileRef.hash,
          encryptionKey,
          Number(fileRef.size)
        );
      } else {
        throw new Error(`Unsupported encryption algorithm: ${algorithm}`);
      }
    } else {
      // Download unencrypted file data. A present FileRef whose content blob 404s
      // is "unavailable" (transient propagation), not "absent" — type it retryable
      // so consumers (e.g. BatchOperations.copyDirectory) don't silently skip it.
      try {
        data = await this.api.downloadBlobAsBytes(
          new Uint8Array([MULTIHASH_BLAKE3, ...fileRef.hash])
        );
      } catch (e) {
        throw as404DirLoadError(e, "file-content blob");
      }
      if (incomplete && hasEncryptedLength(data.length, Number(fileRef.size))) {
        throw new S5FileKeyLostError(path, fileRef.hash, formatCID(fileRef.hash), Number(fileRef.size));
      }
    }

    debug.fs5(' Download complete', {
      path: path,
      size: data.length,
      mediaType: mediaType,
      encrypted
    });

    try {
      return { content: decodeContent(data, mediaType), encrypted, mediaType: fileRef.media_type };
    } finally {
      const duration = performance.now() - startTime;
      debug.fs5(' Performance: GET operation', {
        path: path,
        duration: duration.toFixed(2) + 'ms',
        size: data?.length || 0,
        throughput: data ? ((data.length / 1024) / (duration / 1000)).toFixed(2) + ' KB/s' : 'N/A'
      });
    }
  }

  /**
   * Before `put` uploads or creates anything: may this path be used? Under `.`, `..` and names that
   * change when they are stored nothing new is created, neither the file nor a folder on the way.
   * What is there already under such a name stays usable.
   */
  private async _refuseUnusableNames(folders: string[], fileName: string): Promise<void> {
    refuseDotName(fileName);
    for (let i = 0; i < folders.length; i++) {
      if (!isDotName(folders[i]) && isStorable(folders[i])) continue;
      try {
        await this.getKeySet(await this._preprocessLocalPath(folders.slice(0, i + 1).join("/")), { fresh: true });
      } catch (e) {
        if (!isPathResolutionMiss(e)) throw e;
        throw new S5InvalidPathError(folders[i], isDotName(folders[i]) ? undefined : "changes");
      }
    }
    if (isStorable(fileName)) return;
    const dir = await this._loadDirectory(folders.join("/"), { fresh: true }).catch((e) => {
      if (!isPathResolutionMiss(e)) throw e;
    });
    if (!dir) throw new S5InvalidPathError(fileName, "changes");
    await (await this._entriesOf(dir)).keyToSave(`f:${fileName}`);
  }

  /**
   * Store data at the specified path
   * @param path Path where to store the data (e.g., "home/file.txt")
   * @param data The data to store (string, object, or Uint8Array)
   * @param options Optional parameters like mediaType
   */
  public async put(
    path: string,
    data: any,
    options?: PutOptions
  ): Promise<void> {
    dbg('FS5', 'put', 'ENTER', { path, dataType: typeof data, hasOptions: !!options });
    const startTime = performance.now();
    path = normalizePath(path);
    const segments = path.split("/").filter((s) => s);

    if (segments.length === 0) {
      dbgError('FS5', 'put', 'Cannot put at root');
      throw new Error("Cannot put data at root directory");
    }

    const fileName = segments[segments.length - 1];
    const dirPath = segments.slice(0, -1).join("/") || "";
    dbg('FS5', 'put', 'Path parsed', { fileName, dirPath, segments });

    await this._refuseUnusableNames(segments.slice(0, -1), fileName);

    // Handle null/undefined data
    if (data === null || data === undefined) {
      data = "";
    }

    // Encode the data
    let encodedData: Uint8Array;
    let mediaType = options?.mediaType;

    if (data instanceof Uint8Array) {
      encodedData = data;
      mediaType =
        mediaType ||
        getMediaTypeFromExtension(fileName) ||
        "application/octet-stream";
      debug.fs5(' Binary data detected', {
        path: path,
        size: encodedData.length,
        mediaType: mediaType,
        encoding: 'raw binary'
      });
    } else if (typeof data === "string") {
      encodedData = new TextEncoder().encode(data);
      mediaType =
        mediaType || getMediaTypeFromExtension(fileName) || "text/plain";
      debug.fs5(' Text data detected', {
        path: path,
        size: encodedData.length,
        mediaType: mediaType,
        encoding: 'UTF-8'
      });
    } else {
      // Use CBOR for objects
      encodedData = encodeS5(data);
      mediaType =
        mediaType || getMediaTypeFromExtension(fileName) || "application/cbor";
      debug.fs5(' Object data detected', {
        path: path,
        size: encodedData.length,
        mediaType: mediaType,
        encoding: 'CBOR',
        objectKeys: Object.keys(data || {}).length
      });
    }

    debug.fs5(' Path API: PUT', {
      path: path,
      dataType: data instanceof Uint8Array ? 'binary' : typeof data,
      size: encodedData.length,
      mediaType: mediaType,
      willEncrypt: !!options?.encryption
    });

    // Upload the blob (with or without encryption)
    const blob = new Blob([encodedData as BlobPart]);
    let hash: Uint8Array;
    let size: number;
    let encryptionMetadata: any = undefined;

    if (options?.encryption) {
      // Upload with encryption - store encrypted blob hash and encryption key
      const encryptionKey = options.encryption.key || this.api.crypto.generateSecureRandomBytes(32);

      // Manually encrypt and upload
      const plaintextBlake3Hash = await this.api.crypto.hashBlake3(encodedData);
      const encryptedBlobId = await this._encryptAndUploadBlob(blob, encryptionKey);

      // Store encrypted blob hash (for download) and metadata (for decryption)
      hash = encryptedBlobId.hash;  // This is the encrypted blob's hash
      size = blob.size;  // Original size
      encryptionMetadata = {
        algorithm: 'xchacha20-poly1305',
        key: Array.from(encryptionKey),
        plaintextHash: Array.from(plaintextBlake3Hash),
      };
    } else {
      // Upload without encryption
      const result = await this.uploadBlobWithoutEncryption(blob);
      hash = result.hash;
      size = result.size;
    }

    debug.fs5(' Upload complete', {
      path: path,
      hash: Array.from(hash.slice(0, 8)).map(b => b.toString(16).padStart(2, '0')).join(''),
      size: size,
      encrypted: !!options?.encryption,
      portalUpload: true
    });

    // Create FileRef with encryption metadata if applicable
    const fileRef: FileRef = {
      hash: hash,
      size: size,
      media_type: mediaType,
      timestamp: options?.timestamp
        ? Math.floor(options.timestamp / 1000)
        : Math.floor(Date.now() / 1000),
    };

    // Store encryption metadata in extra field if encrypted
    if (encryptionMetadata) {
      fileRef.extra = new Map([['encryption', encryptionMetadata]]);
    }

    // Update the parent directory
    await this._updateDirectory(dirPath, async (dir, writeKey) => {
      // Create directory if it doesn't exist
      if (!dir) {
        // Create an empty directory structure
        dir = {
          magic: "S5.pro",
          header: {},
          dirs: new Map(),
          files: new Map(),
        };
      }

      const entries = await this._entriesForChange(dir, writeKey);
      await entries.set(`f:${fileName}`, fileRef);
      await entries.store();

      return dir;
    });

    const duration = performance.now() - startTime;
    debug.fs5(' Performance: PUT operation', {
      path: path,
      duration: duration.toFixed(2) + 'ms',
      size: size,
      throughput: ((size / 1024) / (duration / 1000)).toFixed(2) + ' KB/s'
    });
  }

  /**
   * Get metadata for a file or directory at the specified path
   * @param path Path to the file or directory
   * @returns Metadata object or undefined if not found
   */
  public async getMetadata(
    path: string,
    options?: { fresh?: boolean }
  ): Promise<Record<string, any> | undefined> {
    const fresh = options?.fresh;
    path = normalizePath(path);
    const segments = path.split("/").filter((s) => s);

    if (segments.length === 0) {
      // Root directory metadata
      const dir = await this._loadDirectory("", { fresh });
      if (!dir) return undefined;

      debug.fs5(' Path API: METADATA', {
        path: 'root',
        type: 'directory',
        sharded: isLargeFolder(dir)
      });

      return {
        type: "directory",
        name: "root",
        ...(await this._describeFolder(dir)),
      };
    }

    const itemName = segments[segments.length - 1];
    const parentPath = segments.slice(0, -1).join("/") || "";

    // Load parent directory
    const parentDir = await this._loadDirectory(parentPath, { fresh });
    if (!parentDir) return undefined;

    // Check if it's a file (supports HAMT)
    const fileRef = await this._getFileFromDirectory(parentDir, itemName);
    if (fileRef) {
      const metadata = this._extractFileMetadata(fileRef);
      if (isLargeFolder(parentDir) && detailsLost(fileRef)) {
        metadata.mediaType = getMediaTypeFromExtension(itemName) ?? metadata.mediaType;
        metadata.detailsLost = true;
      }
      return {
        type: "file",
        name: itemName,
        ...metadata,
      };
    }

    // Check if it's a directory (supports HAMT)
    const dirRef = await this._getDirectoryFromDirectory(parentDir, itemName);
    if (dirRef) {
      // Load the directory to get its metadata
      const dir = await this._loadDirectory(segments.join("/"), { fresh });
      if (!dir) return undefined;

      return {
        type: "directory",
        name: itemName,
        ...(await this._describeFolder(dir)),
        ...this._extractDirMetadata(dirRef),
        ...(isLargeFolder(parentDir) && detailsLost(dirRef) ? { detailsLost: true } : {}),
      };
    }

    return undefined;
  }

  /**
   * Delete a file or empty directory at the specified path
   * @param path Path to the file or directory to delete
   * @returns true if deleted, false if not found
   */
  public async delete(path: string): Promise<boolean> {
    path = normalizePath(path);
    debug.fs5(' Path API: DELETE', {
      path: path,
      operation: 'remove'
    });
    const segments = path.split("/").filter((s) => s);

    if (segments.length === 0) {
      throw new Error("Cannot delete root directory");
    }

    const itemName = segments[segments.length - 1];
    const parentPath = segments.slice(0, -1).join("/") || "";

    // The answer belongs to the attempt that counted. When a save is refused because another tab
    // was first, the function below runs again on the newer folder and starts from `false`; and if
    // the folder itself is gone by then, it does not run again, so that is reported separately.
    let deleted = false;

    // createParents: false — deleting something under a missing directory deletes nothing,
    // so it must write nothing (it used to create the missing parents on the way).
    await this._updateDirectory(parentPath, async (dir, writeKey) => {
      deleted = false;
      if (!dir) {
        return undefined; // Parent doesn't exist
      }

      const entries = await this._entriesForChange(dir, writeKey);
      const fileKey = `f:${itemName}`;
      const dirKey = `d:${itemName}`;
      let key: string | undefined;
      if (await entries.get(fileKey)) {
        key = fileKey;
      } else {
        // A directory only if it is empty.
        if ((await entries.get(dirKey)) && (await this._isEmptyForDelete(segments.join("/")))) key = dirKey;
      }
      if (key) {
        await entries.remove(key);
        await entries.store();
        deleted = true;
        debug.fs5(' Delete complete', {
          path: path,
          type: key === fileKey ? 'file' : 'directory',
          deleted: true
        });
        return dir;
      }

      return undefined; // No changes
    }, { createParents: false, onParentMissing: () => { deleted = false; } });

    return deleted;
  }

  /**
   * List files and directories at the specified path
   * @param path Path to the directory
   * @returns Async iterator of ListResult items
   */
  public async *list(
    path: string,
    options?: ListOptions
  ): AsyncIterableIterator<ListResult> {
    path = normalizePath(path);
    const dir = await this._loadDirectory(path, { fresh: options?.fresh });

    if (!dir) {
      return; // Directory doesn't exist - return empty iterator
    }

    debug.fs5(' Path API: LIST', {
      path: path,
      isSharded: isLargeFolder(dir),
      withCursor: !!options?.cursor,
      limit: options?.limit
    });

    // Parse cursor if provided
    let startPosition: CursorData | undefined;
    if (options?.cursor !== undefined) {
      try {
        startPosition = this._parseCursor(options.cursor);
      } catch (e) {
        throw new Error(`Invalid cursor: ${e}`);
      }
    }

    // Large and small folders have different orders. A cursor from the other kind (the folder has
    // crossed 1,000 entries between two pages) cannot be continued: start again. Entries are then
    // seen twice, but none is left out.
    const large = isLargeFolder(dir);
    if (!!startPosition?.path !== large) startPosition = undefined;

    if (large) {
      const entries = await this._entriesOf(dir);
      const after = startPosition && `${startPosition.type === "file" ? "f" : "d"}:${startPosition.position}`;
      let count = 0;
      // Whoever sets no limit wants everything: load the next parts of the tree meanwhile.
      for await (const [key, ref] of entries.entries(after, options?.limit ? 0 : 3)) {
        yield this._listResult(key.slice(2), ref, true);
        if (options?.limit && ++count >= options.limit) return;
      }
      return;
    }

    // Collect all items for consistent ordering
    const allItems: Array<{
      name: string;
      type: "file" | "directory";
      data: any;
    }> = [];

    // Add all files
    for (const [name, fileRef] of dir.files) {
      allItems.push({ name, type: "file", data: fileRef });
    }

    // Add all directories
    for (const [name, dirRef] of dir.dirs) {
      allItems.push({ name, type: "directory", data: dirRef });
    }

    // Sort items for consistent ordering (files first, then by name)
    allItems.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === "file" ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });

    // Find start position if cursor provided
    let startIndex = 0;
    if (startPosition) {
      const foundIndex = allItems.findIndex(
        (item) =>
          item.name === startPosition.position &&
          item.type === startPosition.type
      );
      if (foundIndex >= 0) {
        startIndex = foundIndex + 1; // Start after the cursor position
      }
    }

    // Apply limit if provided
    const limit = options?.limit;
    let count = 0;

    // Yield items starting from cursor position
    for (let i = startIndex; i < allItems.length; i++) {
      if (limit && count >= limit) {
        break;
      }

      const item = allItems[i];
      yield this._listResult(item.name, item.data, false);
      count++;
    }
  }

  /** An entry as `list` reports it; the same for small and large folders. */
  private _listResult(name: string, ref: FileRef | DirRef, large: boolean): ListResult {
    const type = "link" in ref ? "directory" : "file";
    const seconds = "link" in ref ? ref.ts_seconds : ref.timestamp;
    const result: ListResult = {
      name,
      type,
      cursor: this._encodeCursor({
        position: name,
        type,
        ...(large ? { path: [] } : { timestamp: Date.now() }),
      }),
    };
    if (!("link" in ref)) {
      result.size = Number(ref.size);
      result.mediaType = ref.media_type;
    }
    result.timestamp = seconds ? seconds * 1000 : undefined; // Convert to milliseconds
    if (large && detailsLost(ref)) {
      if (type === "file") result.mediaType = getMediaTypeFromExtension(name) ?? "application/octet-stream";
      result.detailsLost = true;
    }
    return result;
  }

  public async uploadBlobWithoutEncryption(
    blob: Blob
  ): Promise<{ hash: Uint8Array; size: number }> {
    const blobIdentifier = await this.api.uploadBlob(blob);
    return {
      hash: blobIdentifier.hash.subarray(1), // Remove multihash prefix
      size: blob.size,
    };
  }

  public async downloadAndDecryptBlob(
    hash: Uint8Array,
    encryptionKey: Uint8Array,
    size: number
  ): Promise<Uint8Array> {
    // Download encrypted blob. A 404 of a referenced file's content blob is
    // "unavailable" (transient), not "absent" — type it retryable so consumers
    // don't treat a transiently-unavailable file as missing/skippable.
    let encryptedData: Uint8Array;
    try {
      encryptedData = await this.api.downloadBlobAsBytes(
        new Uint8Array([MULTIHASH_BLAKE3, ...hash])
      );
    } catch (e) {
      throw as404DirLoadError(e, "file-content blob");
    }

    const maxChunkSizeAsPowerOf2 = 18;
    const maxChunkSize = 262144; // 256 KiB
    const chunkCount = Math.ceil(size / maxChunkSize);

    const decryptedChunks: Uint8Array[] = [];

    // Decrypt each chunk
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
      const chunkStart = chunkIndex * (maxChunkSize + 16); // +16 for poly1305 tag
      // The last chunk is all that is left: up to beta.58, `uploadBlobEncrypted` put the padding on top
      // of a last chunk that was full already (sizes that are an exact multiple of 262,144 bytes).
      const chunkEnd =
        chunkIndex === chunkCount - 1 ? encryptedData.length : (chunkIndex + 1) * (maxChunkSize + 16);
      const encryptedChunk = encryptedData.slice(chunkStart, chunkEnd);

      const decrypted = await this.api.crypto.decryptXChaCha20Poly1305(
        encryptionKey,
        encodeLittleEndian(chunkIndex, 24),
        encryptedChunk
      );

      decryptedChunks.push(decrypted);
    }

    // Combine all decrypted chunks
    const combined = new Uint8Array(
      decryptedChunks.reduce((total, chunk) => total + chunk.length, 0)
    );
    let offset = 0;
    for (const chunk of decryptedChunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }

    // Return only the original size (remove padding)
    return combined.slice(0, size);
  }

  /**
   * Encrypt a blob and upload it, returning the encrypted blob's hash
   * @param blob Blob to encrypt
   * @param encryptionKey Encryption key (32 bytes)
   * @returns Encrypted blob identifier with hash
   */
  private async _encryptAndUploadBlob(
    blob: Blob,
    encryptionKey: Uint8Array
  ): Promise<{ hash: Uint8Array; size: number }> {
    const size = blob.size;
    const maxChunkSize = 262144; // 256 KiB
    const chunkCount = Math.ceil(size / maxChunkSize);

    let encryptedBlob = new Blob();

    // Encrypt each chunk
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
      const chunkStart = chunkIndex * maxChunkSize;
      const chunkEnd = Math.min((chunkIndex + 1) * maxChunkSize, size);
      const plaintext = new Uint8Array(
        await blob.slice(chunkStart, chunkEnd).arrayBuffer()
      );

      const encrypted = await this.api.crypto.encryptXChaCha20Poly1305(
        encryptionKey,
        encodeLittleEndian(chunkIndex, 24),
        plaintext
      );

      encryptedBlob = new Blob([encryptedBlob as BlobPart, encrypted as BlobPart]);
    }

    // Upload encrypted blob
    const encryptedBlobIdentifier = await this.api.uploadBlob(encryptedBlob);

    return {
      hash: encryptedBlobIdentifier.hash.subarray(1), // Remove multihash prefix
      size: encryptedBlob.size,
    };
  }

  /**
   * Encrypt a blob with a new key and store it in ONE upload. Portals take at most 33,554,432 bytes
   * (33,552,384 before encryption); use `uploadFileEncrypted` for everything that may be larger.
   */
  public async uploadBlobEncrypted(
    blob: Blob
  ): Promise<{ hash: Uint8Array; size: number; encryptionKey: Uint8Array; encryptedBlobHash: Uint8Array; padding: number }> {
    const hash = await this.api.crypto.hashBlake3Blob(blob);
    const layout = layoutOf(blob.size);
    const encryptionKey = this.api.crypto.generateSecureRandomBytes(32);
    const encrypted = await encryptChunks(this.api.crypto, blob, encryptionKey, layout, 0, layout.chunks);
    const encryptedBlobIdentifier = await this.api.uploadBlob(encrypted.blob);
    return {
      hash,
      size: blob.size,
      encryptionKey,
      encryptedBlobHash: encryptedBlobIdentifier.hash.subarray(1),
      padding: layout.padding,
    };
  }

  /**
   * Encrypt a file of any size with a new key and store it. The file is read, encrypted and sent
   * piece by piece (33 MB each) and never as a whole in memory. Lost connections and a busy portal are waited
   * out. After a restart, the same call with the same `File` goes on where it stopped.
   *
   * The CID contains the key. Call `forgetUpload(file)` once your app has saved the CID.
   */
  public uploadFileEncrypted(file: Blob, options?: UploadFileOptions): Promise<UploadedFile> {
    return uploadFileEncrypted(this.api, file, options);
  }

  /** Remove what this device remembers about an upload of `file`, finished or not. */
  public forgetUpload(file: Blob): Promise<void> {
    return forgetUpload(this.api, file);
  }

  /**
   * Read a file stored by `uploadFileEncrypted` or `uploadBlobEncrypted`, given its full encrypted CID,
   * as a stream. Nothing is loaded before the first read, then a few pieces at a time (`parallel`).
   */
  public openFileEncrypted(cid: string | Uint8Array, options?: OpenFileOptions): Promise<EncryptedFile> {
    return openFileEncrypted(this.api, cid, options);
  }

  async createDirectory(path: string, name: string): Promise<DirRef> {
    dbg('DIRECTORY', 'createDirectory', 'ENTER', { path, name });
    // TODO validateFileSystemEntityName(name);
    refuseDotName(name);

    let dirReference: DirRef | undefined;

    const preprocessedPath = await this._preprocessLocalPath(path);
    dbg('DIRECTORY', 'createDirectory', 'Preprocessed path', { path: this._pathLabelFromUri(preprocessedPath) });

    const res = await this.runTransactionOnDirectory(
      preprocessedPath,
      async (dir, writeKey) => {
        const entries = await this._entriesForChange(dir, writeKey);
        if (await entries.get(`d:${name}`)) {
          dbgError('DIRECTORY', 'createDirectory', 'Subdirectory already exists', new Error(`name: ${name}`));
          throw new Error(
            "Directory already contains a subdirectory with the same name"
          );
        }
        await entries.keyToSave(`d:${name}`);
        dirReference = await this._createDirectory(name, writeKey);
        await entries.set(`d:${name}`, dirReference);
        await entries.store();
        return dir;
      }
    );
    dbg('DIRECTORY', 'createDirectory', 'Transaction complete, unwrapping...', { resultType: res.type });
    res.unwrap();
    dbg('DIRECTORY', 'createDirectory', 'SUCCESS', { path, name });
    return dirReference!;
  }
  public async createFile(
    directoryPath: string,
    fileName: string,
    fileVersion: { ts: number; data: any },
    mediaType?: string
  ): Promise<FileRef> {
    // TODO validateFileSystemEntityName(name);
    refuseDotName(fileName);

    let fileReference: FileRef | undefined;

    const res = await this.runTransactionOnDirectory(
      await this._preprocessLocalPath(directoryPath),
      async (dir, writeKey) => {
        const entries = await this._entriesForChange(dir, writeKey);
        await entries.keyToSave(`f:${fileName}`);
        if (await entries.get(`f:${fileName}`)) {
          throw new Error("Directory already contains a file with the same name");
        }
        const file: FileRef = {
          hash: new Uint8Array(32), // Placeholder - should be computed from data
          size: 0,
          media_type: mediaType,
          timestamp: fileVersion.ts,
        };
        await entries.set(`f:${fileName}`, file);
        await entries.store();
        fileReference = file;

        return dir;
      }
    );
    res.unwrap();
    return fileReference!;
  }

  private async runTransactionOnDirectory(
    uri: string,
    transaction: DirectoryTransactionFunction
  ): Promise<DirectoryTransactionResult> {
    const release = await this.directoryLocks.acquire(uri);
    try {
    dbg('DIRECTORY', 'runTransactionOnDirectory', 'ENTER', { path: this._pathLabelFromUri(uri) });

    const maxRetries = 5;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      dbg('DIRECTORY', 'runTransactionOnDirectory', `Attempt ${attempt}/${maxRetries}`, { path: this._pathLabelFromUri(uri) });

      // Resolve the key set FRESH, on every attempt: whether each ancestor still links the
      // next is exactly what another tab may have just changed. A key set resolved through
      // the 30 s cache can name a directory another tab deleted (the write lands unlinked —
      // lost) or miss one it just created. Resolution failures are THROWN, before the
      // transaction function runs, so a caller can tell "a directory on this path does not
      // exist" from a failed update (see `_updateDirectory`). Only a retryable load error is
      // retried here — resolution reads the network too, and a transient 404 must not fail a
      // write that the target read below would have retried.
      let ks: KeySet;
      try {
        ks = await this.getKeySet(uri, { fresh: true });
      } catch (resolutionError: any) {
        if (isS5DirectoryLoadError(resolutionError) && resolutionError.retryable && attempt < maxRetries) {
          dbgError('DIRECTORY', 'runTransactionOnDirectory', `Key-set resolution failed (attempt ${attempt}), retrying`, resolutionError);
          await new Promise(r => setTimeout(r, 100 * attempt));
          continue;
        }
        throw resolutionError;
      }
      if (ks.writeKey == null) {
        // The address holds the keys of the root: name the path, never the address.
        dbgError('DIRECTORY', 'runTransactionOnDirectory', 'Missing write access', { path: this._pathLabelFromUri(uri) });
        throw new Error(`Missing write access for "${this._pathLabelFromUri(uri)}"`);
      }
      dbg('DIRECTORY', 'runTransactionOnDirectory', 'Got keyset', {
        hasWriteKey: !!ks.writeKey,
        hasEncryptionKey: !!ks.encryptionKey,
        publicKey: ks.publicKey
      });
      // What is saved here is signed with this key, and it arrives only at the address that belongs
      // to it. If the folder above names another address, the save would be reported as done and lost.
      const kp = await this.api.crypto.newKeyPairEd25519(ks.writeKey);
      if (bytesToHex(kp.publicKey.subarray(-32)) !== bytesToHex(ks.publicKey.subarray(-32))) {
        throw new Error(
          `Missing write access for the folder "${this._pathLabelFromUri(uri)}": its address does not follow from ` +
            "its name. It was linked from elsewhere, or its name was changed when it was stored. Nothing was saved."
        );
      }

      // Re-fetch directory metadata on each attempt to get current revision
      let dir: { directory: DirV1; entry?: RegistryEntry } | undefined;
      try {
        dbg('DIRECTORY', 'runTransactionOnDirectory', 'Fetching directory metadata...');
        // Bypass the cache: each retry must read the live revision, else the loop
        // would spin on a constant stale revision and fail.
        const label = this._pathLabelFromUri(uri);
        dir = await this._getDirectoryMetadata(ks, {
          fresh: true,
          path: label,
          // A linked directory with no entry must never be rebuilt from an empty one
          // (that republished it at revision 1 over its real contents).
          requireEntry: label !== "",
        });
        dbg('DIRECTORY', 'runTransactionOnDirectory', 'Got directory metadata', {
          hasDirectory: !!dir?.directory,
          hasEntry: !!dir?.entry,
          entryRevision: dir?.entry?.revision,
          fileCount: dir?.directory?.files?.size,
          dirCount: dir?.directory?.dirs?.size
        });
      } catch (metadataError: any) {
        dbgError('DIRECTORY', 'runTransactionOnDirectory', `_getDirectoryMetadata failed (attempt ${attempt})`, metadataError);
        // Retry only transient failures. An explicitly non-retryable error
        // (retryable === false) will not improve by retrying, so surface it now.
        const nonRetryable = metadataError?.retryable === false;
        if (!nonRetryable && attempt < maxRetries) {
          await new Promise(r => setTimeout(r, 100 * attempt));
          continue;
        }
        // Preserve the original (typed) error so the retryable marker survives.
        return new DirectoryTransactionResult(
          DirectoryTransactionResultType.Error,
          metadataError
        );
      }

      const willUseRevision = (dir?.entry?.revision ?? 0) + 1;
      dbg('REVISION', 'runTransactionOnDirectory', `Revision planning`, {
        currentRevision: dir?.entry?.revision ?? 'none',
        willUseRevision,
        attempt
      });

      try {
        dbg('DIRECTORY', 'runTransactionOnDirectory', 'Executing transaction function...');
        const transactionRes = await transaction(
          dir?.directory ?? {
            magic: "S5.pro",
            header: {},
            dirs: new Map(),
            files: new Map(),
          },
          ks.writeKey!
        );
        if (transactionRes == null) {
          dbg('DIRECTORY', 'runTransactionOnDirectory', 'Transaction returned null (not modified)');
          return new DirectoryTransactionResult(
            DirectoryTransactionResultType.NotModified
          );
        }
        dbg('DIRECTORY', 'runTransactionOnDirectory', 'Transaction returned modified directory', {
          fileCount: transactionRes.files?.size,
          dirCount: transactionRes.dirs?.size
        });

        // Entries in a tree are only ever stored in the new form. Everything that changes a folder
        // goes through `FolderEntries.store()`, which sees to that.
        if (isLargeFolder(transactionRes) && transactionRes.magic === MAGIC_SMALL_FOLDER) {
          throw new Error("Internal error: a large folder was changed without storing its entries");
        }

        // TODO Make sure this is secure
        dbg('DIRECTORY', 'runTransactionOnDirectory', 'Serializing directory...');
        const serialized = DirV1Serialiser.serialise(transactionRes);
        dbg('DIRECTORY', 'runTransactionOnDirectory', 'Serialized', { byteLength: serialized.length });

        const newBytes =
          ks.encryptionKey !== undefined
            ? await encryptMutableBytes(
                serialized,
                ks.encryptionKey!,
                this.api.crypto
              )
            : serialized;
        dbg('DIRECTORY', 'runTransactionOnDirectory', 'Prepared bytes for upload', {
          encrypted: ks.encryptionKey !== undefined,
          byteLength: newBytes.length
        });

        dbg('UPLOAD', 'runTransactionOnDirectory', 'Uploading directory blob...');
        const cid = await this.api.uploadBlob(new Blob([newBytes as BlobPart]));
        dbg('UPLOAD', 'runTransactionOnDirectory', 'Upload complete', { cidHash: cid.hash });

        const revisionToUse = (dir?.entry?.revision ?? 0) + 1;

        dbg('REGISTRY', 'runTransactionOnDirectory', 'Creating registry entry', {
          revision: revisionToUse,
          publicKey: kp.publicKey
        });
        const entry = await createRegistryEntry(
          kp,
          cid.hash,
          revisionToUse,
          this.api.crypto
        );

        dbg('REGISTRY', 'runTransactionOnDirectory', 'Setting registry entry...');
        await this.api.registrySet(entry);
        // Invalidate only the written directory's key (siblings/ancestors stay valid:
        // a child's content change does not alter the parent's stable DirRef link).
        this._dirMetaCache.delete(bytesToHex(ks.publicKey));
        dbg('REGISTRY', 'runTransactionOnDirectory', 'Registry entry set successfully');

        dbg('DIRECTORY', 'runTransactionOnDirectory', 'SUCCESS', { revision: revisionToUse });
        return new DirectoryTransactionResult(DirectoryTransactionResultType.Ok);
      } catch (e: any) {
        const message = (typeof e === 'string' ? e : (e?.message || '')).toLowerCase();
        const isRevisionError = message.includes('revision') && message.includes('low');

        dbgError('DIRECTORY', 'runTransactionOnDirectory', `Error on attempt ${attempt}`, {
          error: e?.message || e,
          isRevisionError,
          dirEntryRevision: dir?.entry?.revision,
          attemptedRevision: (dir?.entry?.revision ?? 0) + 1,
          stack: typeof e?.stack === 'string' ? e.stack.split('\n').slice(0, 5) : undefined
        });

        if (isRevisionError && attempt < maxRetries) {
          dbg('REVISION', 'runTransactionOnDirectory', `Revision conflict, retrying (${attempt}/${maxRetries})...`);
          // Small delay before retry
          await new Promise(r => setTimeout(r, 50 * attempt));
          continue;
        }

        dbgError('DIRECTORY', 'runTransactionOnDirectory', 'FAILED - returning error', { attempt, maxRetries });
        return new DirectoryTransactionResult(
          DirectoryTransactionResultType.Error,
          e
        );
      }
    }

    // Should not reach here, but TypeScript needs a return
    return new DirectoryTransactionResult(
      DirectoryTransactionResultType.Error,
      new Error('Max retries exceeded')
    );
    } finally {
      release();
    }
  }

  /**
   * Ensure the identity's root directory has its `home` and `archive`
   * subdirectories. Safe to call on every connect.
   *
   * CRITICAL: this must distinguish a genuinely *new* identity from an
   * *existing* one that transiently failed to load, and must NEVER recreate
   * home/archive in the latter case — doing so republishes them empty at a
   * valid next revision and orphans the entire user subtree.
   *
   * - Root has no registry entry            -> genuinely new -> create home/archive.
   * - Root entry exists but the blob 404s   -> transient: _getDirectoryMetadata
   *                                            throws a RETRYABLE error here; we
   *                                            surface it (caller retries), never
   *                                            recreate.
   * - Root loads fine WITH home & archive    -> already initialised -> no-op.
   * - Root loads fine but MISSING home/archive (no transient failure) -> a
   *   structurally incomplete root (e.g. a crash mid-setup). Retrying can't fix
   *   it, so throw a NON-retryable error pointing at the explicit repair path,
   *   instead of recreating (which risks orphaning if our read is ever wrong).
   *
   * @param opts.repair  Opt-in heal for a genuinely-incomplete root. Creation
   *   is still guarded by `_createDirectory`, which links to (never overwrites)
   *   any populated directory found at a child key.
   */
  public async ensureIdentityInitialized(opts?: { repair?: boolean }): Promise<void> {
    const rootUri = await this._buildRootWriteURI();
    const rootKs = await this.getKeySet(rootUri);

    // Read the root directly. A transient 404 on an existing root throws a
    // retryable error here (Fix B) rather than masquerading as an empty dir, so
    // we can never reach the recreate path on a transient *blob* failure.
    // A root whose blob is unretrievable throws here (the beta.50 guard). Without an
    // explicit repair that MUST surface — recreating home/archive over a transient
    // failure is the orphaning bug. With `{ repair: true }`, delegate to the same
    // path-scoped primitive a consumer would call: it re-checks the blob (so a 404
    // that has since cleared is a no-op) and rebuilds the root with home/archive
    // RE-LINKED, which makes root recovery lossless. Bounded to a single attempt.
    let rootMeta: { directory: DirV1; entry?: RegistryEntry } | undefined;
    let repairAttempted = false;
    for (;;) {
      try {
        rootMeta = await this._getDirectoryMetadata(rootKs, { fresh: true, path: "" });
        break;
      } catch (e: any) {
        if (
          repairAttempted ||
          !opts?.repair ||
          !isS5DirectoryLoadError(e) ||
          (e.reason !== "blob-unavailable" && e.reason !== "blob-not-found")
        ) {
          throw e;
        }
        repairAttempted = true;
        await this.repairDirectory("");
      }
    }

    // A `registryGet` that returns undefined (no entry) is AMBIGUOUS in a DHT: it
    // means EITHER a genuinely new identity OR a transient lookup miss (P2P
    // slowness on reconnect — registryGet returns undefined, it does not throw).
    // Concluding "new" on a transient miss and creating empty home/archive can
    // orphan an existing user's data for that session. So before treating the
    // root as genuinely new, confirm the miss with a few bounded retries to give
    // a slow lookup a chance to resolve. (This is the registry-lookup analogue of
    // Fix B's blob-404 typing; the registry layer cannot distinguish absent from
    // unavailable, so the safe default for this high-stakes, once-per-connect path
    // is to retry rather than immediately recreate. Cost falls only on a genuinely
    // new identity's first connect.) See docs IMPLEMENTATION note on the residual
    // registry absent-vs-unavailable ambiguity.
    for (let attempt = 0; rootMeta === undefined && attempt < 2; attempt++) {
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
      rootMeta = await this._getDirectoryMetadata(rootKs, { fresh: true, path: "" });
    }

    const rootExists = rootMeta?.entry !== undefined;
    const dir = rootMeta?.directory;
    // Through _getDirectoryFromDirectory, which also looks into a large folder: reading the
    // inline map directly would misclassify a healthy large root as incomplete.
    const hasHome = dir ? !!(await this._getDirectoryFromDirectory(dir, "home"))?.link : false;
    const hasArchive = dir ? !!(await this._getDirectoryFromDirectory(dir, "archive"))?.link : false;

    if (dir && hasHome && hasArchive) {
      return; // already initialised
    }

    // A root that EXISTS yet loaded with NEITHER home nor archive is anomalous:
    // a healthy initialised root always has both, and a transient 404 would have
    // thrown above (Fix B). This is the orphaning pattern — recreating both here
    // is exactly what wiped data. It is not transient, so retrying won't help.
    // Refuse by default and expose an explicit, opt-in repair so the guard never
    // permanently strands an identity.
    //
    // A root that has ONE of home/archive but not the other is a legitimate
    // partial state (e.g. a `put` created `home` before init ran), so we fall
    // through and add only the missing one. `_createDirectory` (Fix C) still
    // guarantees we never overwrite a populated directory while doing so.
    if (rootExists && !hasHome && !hasArchive && !opts?.repair) {
      throw new S5DirectoryLoadError(
        "Root directory exists but contains neither home nor archive " +
        "(incomplete or corrupt initialisation). Refusing to recreate both " +
        "automatically — that is the data-orphaning pattern. Call " +
        "ensureIdentityInitialized({ repair: true }) to heal it.",
        { retryable: false }
      );
    }

    // Either genuinely new (no root entry) or an explicit repair: create the
    // missing subdirectories. _createDirectory guarantees we never overwrite an
    // existing populated directory while doing so.
    const res = await this.runTransactionOnDirectory(
      rootUri,
      async (d, writeKey) => {
        let hasChanges = false;
        const entries = await this._entriesForChange(d, writeKey);
        for (const name of ["home", "archive"]) {
          const existingRef = (await entries.get(`d:${name}`)) as DirRef | undefined;
          if (!existingRef || !existingRef.link) {
            await entries.set(`d:${name}`, await this._createDirectory(name, writeKey));
            hasChanges = true;
          }
        }
        if (!hasChanges) return undefined;
        await entries.store();
        return d;
      }
    );
    if (res.type === DirectoryTransactionResultType.Error) {
      // Preserve the typed (retryable) error so callers can act on it.
      throw res.e ?? res;
    }
  }

  /**
   * Repair ONE directory whose blob is unretrievable, after a specific failure.
   *
   * beta.50 made a directory-blob 404 throw a retryable `S5DirectoryLoadError`
   * rather than synthesising an empty directory — the right call, since treating a
   * transient 404 as "empty" is what silently orphaned user subtrees. But when a
   * blob is *genuinely* gone (a storage outage during which the registry advanced to
   * a revision whose blob never persisted), that guard leaves no way back: the
   * directory can neither be read nor written, and nothing beneath it can even be
   * addressed. This is the escape hatch.
   *
   * It is deliberately REACTIVE and single-directory: call it with the path from a
   * failure you have actually observed (`err.path`), never speculatively.
   *
   * **Safety property (contract, not just implementation):** the directory is
   * re-read here with the cache bypassed. If the blob comes back, this is a no-op
   * (`reason: "loadable"`, zero writes) — so a 404 that was genuinely transient and
   * has since resolved can never be turned into a rebuild. Retry with backoff first;
   * repair is the escape hatch, not the retry.
   *
   * **Loss:** for a non-root path the replacement is EMPTY — the lost blob held the
   * child names, so there is nothing to enumerate. The subtree is not destroyed:
   * child keys derive from the parent write key plus the name, so re-writing a known
   * path re-links the surviving children. For the root (`""`) the repair is lossless:
   * `home`/`archive` are conventional and are re-linked in the same write.
   *
   * @param path Logical path of the directory to repair (`""` for the filesystem root).
   */
  public async repairDirectory(path: string): Promise<RepairResult> {
    const logical = path.split("/").filter((s) => s).join("/");
    // Validates the path and gives us the same lock key ordinary writes use, so a
    // repair can never race a concurrent transaction on the same directory.
    const uri = await this._preprocessLocalPath(logical);
    const release = await this.directoryLocks.acquire(uri);
    try {
      dbg('DIRECTORY', 'repairDirectory', 'ENTER', { path: logical });
      const ks = await this._deriveKeySetForPath(logical);
      const publicKey = bytesToHex(ks.publicKey);

      // Never write to a key the parent links elsewhere (an externally-linked or
      // mounted directory): repair needs the DERIVED write key, so if the derived
      // public key is not the one in the parent's link, refuse rather than write to
      // the wrong directory.
      if (logical !== "" && !(await this._pathIsDerivable(logical, ks))) {
        dbg('DIRECTORY', 'repairDirectory', 'Parent links a non-derived key - refusing', { path: logical });
        return { repaired: false, reason: "not-derivable", path: logical, publicKey };
      }

      // Re-check with the cache bypassed — the safety property.
      let meta: { directory: DirV1; entry?: RegistryEntry } | undefined | null;
      try {
        // bypassBlobCache: the question is whether the NETWORK still has the blob; bytes
        // this instance happens to hold must not turn "lost" into "loadable".
        meta = await this._getDirectoryMetadata(ks, { fresh: true, path: logical, bypassBlobCache: true });
      } catch (e: any) {
        // Only an unretrievable BLOB is repairable. Anything else (a transport error,
        // MissingEncryptionKey, a registry nobody could be asked, ...) is not this
        // function's business — rebuilding because the registry was unreachable would
        // replace a healthy directory once a peer answers the follow-up read below.
        if (!isS5DirectoryLoadError(e) || (e.reason !== "blob-unavailable" && e.reason !== "blob-not-found")) throw e;
        meta = null;
      }
      if (meta !== null) {
        const reason =
          meta === undefined
            ? "absent"
            : (await this._areEntriesStored(meta.directory))
              ? "loadable"
              : "entries-unavailable";
        dbg('DIRECTORY', 'repairDirectory', 'Nothing to repair', { path: logical, reason });
        return { repaired: false, reason, path: logical, publicKey };
      }

      // The blob is unretrievable but the entry tells us the revision to advance past.
      const entry = await this.api.registryGet(ks.publicKey);
      if (entry === undefined) {
        return { repaired: false, reason: "absent", path: logical, publicKey };
      }
      const previousRevision = entry.revision;
      const newRevision = previousRevision + 1;

      const replacement: DirV1 = {
        magic: "S5.pro",
        header: {},
        dirs: new Map(),
        files: new Map(),
      };
      const relinked: string[] = [];
      if (logical === "") {
        // Root repair is lossless: every path is confined to home/ or archive/
        // (_preprocessLocalPath), so re-linking both reconstructs the root exactly.
        // `linkIfPresent` keeps this working when a child's blob is missing too —
        // a DirRef carries only the deterministic public key, so the child is never
        // written to at all.
        for (const name of ["home", "archive"]) {
          replacement.dirs.set(
            name,
            await this._createDirectory(name, ks.writeKey!, {
              linkIfPresent: true,
              path: name,
            })
          );
          relinked.push(name);
        }
      }

      const serialized = DirV1Serialiser.serialise(replacement);
      const newBytes =
        ks.encryptionKey !== undefined
          ? await encryptMutableBytes(serialized, ks.encryptionKey, this.api.crypto)
          : serialized;
      const cid = await this.api.uploadBlob(new Blob([newBytes as BlobPart]));
      const kp = await this.api.crypto.newKeyPairEd25519(ks.writeKey!);
      const newEntry = await createRegistryEntry(
        kp,
        cid.hash,
        newRevision,
        this.api.crypto
      );
      await this.api.registrySet(newEntry);
      this._dirMetaCache.delete(publicKey);

      dbg('DIRECTORY', 'repairDirectory', 'REPAIRED', { path: logical, previousRevision, newRevision, relinked });
      return relinked.length > 0
        ? { repaired: true, path: logical, publicKey, previousRevision, newRevision, relinked }
        : { repaired: true, path: logical, publicKey, previousRevision, newRevision };
    } finally {
      release();
    }
  }

  /**
   * Does the network still have the whole list of this folder's entries? (Only a large folder keeps
   * it in blobs of its own.) Part of `repairDirectory`: the answer "loadable" would be wrong for a
   * folder that cannot be read. It is not rebuilt: that would lose the entries that are there.
   */
  private async _areEntriesStored(dir: DirV1): Promise<boolean> {
    if (!isLargeFolder(dir)) return true;
    try {
      const entries = await FolderEntries.open(dir, this._treeBlobs(dir, true));
      for await (const _ of entries.entries(undefined, 3)) void _;
      return true;
    } catch (e) {
      if (isS5DirectoryLoadError(e) && (e.reason === "blob-unavailable" || e.reason === "blob-not-found")) return false;
      throw e;
    }
  }

  /**
   * Keyset for a path derived purely from the identity's root write key — no reads.
   *
   * `getKeySet` resolves a child's public key by READING its parent, so it cannot
   * address a descendant of an unloadable directory, which is exactly the situation
   * a repair has to work in. Child write keys are deterministic
   * (`_deriveWriteKeyForChildDirectory`), so the whole chain can be derived offline.
   * The shape matches `getKeySet`'s: nested directories carry no encryption key
   * (they are written unencrypted); the root keeps its encrypted-mutable keyset.
   */
  private async _deriveKeySetForPath(logical: string): Promise<KeySet> {
    const rootKs = await this.getKeySet(await this._buildRootWriteURI());
    if (logical === "") return rootKs;
    let writeKey = rootKs.writeKey!;
    for (const segment of logical.split("/")) {
      writeKey = await this._deriveWriteKeyForChildDirectory(writeKey, segment);
    }
    const publicKey = (await this.api.crypto.newKeyPairEd25519(writeKey)).publicKey;
    return { publicKey, writeKey, encryptionKey: undefined };
  }

  /**
   * Does the parent link this name to the key we derived? Used to refuse repairing a
   * directory that was linked in from elsewhere rather than created by
   * `_createDirectory`. An unloadable or silent parent is not evidence against the
   * derivation (that is the case repair exists for), so those answer `true`.
   */
  private async _pathIsDerivable(logical: string, ks: KeySet): Promise<boolean> {
    const segments = logical.split("/");
    const name = segments.pop()!;
    let ref: DirRef | undefined;
    try {
      // Fresh: this read gates a WRITE (the repair), so it must not trust a cached parent.
      const parentDir = await this._loadDirectory(segments.join("/"), { fresh: true });
      ref = parentDir && (await this._getDirectoryFromDirectory(parentDir, name));
    } catch {
      return true; // parent unloadable, or the part of a large one with this name: the derivation stands alone
    }
    if (!ref || ref.link.type !== "mutable_registry_ed25519" || !ref.link.publicKey) {
      return true;
    }
    return bytesToHex(ref.link.publicKey) === bytesToHex(ks.publicKey.subarray(1));
  }

  /**
   * Derive a write key for a child directory deterministically
   * @param parentWriteKey Parent directory's write key
   * @param childName Name of the child directory
   * @returns Write key for the child directory
   */
  private async _deriveWriteKeyForChildDirectory(
    parentWriteKey: Uint8Array,
    childName: string
  ): Promise<Uint8Array> {
    // Derive child write key by hashing parent write key + child name
    const childNameBytes = new TextEncoder().encode(childName);
    
    // Use deriveHashString which accepts variable-length tweak data
    return deriveHashString(parentWriteKey, childNameBytes, this.api.crypto);
  }

  async _createDirectory(
    name: string,
    parentWriteKey: Uint8Array,
    opts?: { linkIfPresent?: boolean; path?: string }
  ): Promise<DirRef> {
    dbg('DIRECTORY', '_createDirectory', 'ENTER', { name });

    // Derive write key deterministically from parent
    const newWriteKey = await this._deriveWriteKeyForChildDirectory(parentWriteKey, name);

    const ks = await this._deriveKeySetFromWriteKey(newWriteKey);
    dbg('DIRECTORY', '_createDirectory', 'Derived keyset', { publicKey: ks.publicKey });

    const kp = await this.api.crypto.newKeyPairEd25519(newWriteKey);

    // Defense-in-depth: NEVER overwrite a live directory with a fresh empty blob.
    // The target's registry key is deterministic, so an entry already living here
    // means a directory exists at this key. Republishing an empty blob over it
    // (the root data-loss bug, via a wrongly-"missing" home/archive) would orphan
    // its contents. So before writing anything, load what's there:
    //   - non-empty & loadable  -> link to the EXISTING directory, write nothing.
    //   - 404 / unloadable       -> refuse (retryable); the blob may be propagating
    //                               and could be a populated directory.
    //   - absent or empty        -> safe to create/recreate.
    // Note: `delete` only removes EMPTY directories and never clears the child's
    // registry entry, so a normal delete->recreate leaves an empty entry here and
    // is unaffected by this guard.
    dbg('REGISTRY', '_createDirectory', 'Checking existing directory at target key...', { publicKey: kp.publicKey });
    let existing: { directory: DirV1; entry?: RegistryEntry } | undefined;
    try {
      existing = await this._getDirectoryMetadata(ks, { fresh: true, path: opts?.path });
    } catch (e: any) {
      // A directory whose blob we cannot load may still be linked to safely: a
      // DirRef carries only the public key, which is deterministic, so linking
      // writes NOTHING to the child. `repairDirectory` opts into this so a root
      // rebuild can re-link home/archive even when their blobs are also missing;
      // ordinary writes keep the loud refusal below (they asked to create, and a
      // silent link to an unreadable directory would hide the failure).
      if (opts?.linkIfPresent && isS5DirectoryLoadError(e)) {
        const entry = await this.api.registryGet(ks.publicKey);
        if (entry !== undefined) {
          dbg('DIRECTORY', '_createDirectory', 'Unloadable but present - linking without writing', { name });
          return {
            link: {
              type: "mutable_registry_ed25519",
              publicKey: kp.publicKey.subarray(1),
            },
            ts_seconds: Math.floor(Date.now() / 1000),
          };
        }
      }
      // Typed already, or certain not to change (a form this version cannot read): pass it on.
      if (isS5DirectoryLoadError(e) || isS5FolderFormatError(e)) throw e;
      throw new S5DirectoryLoadError(
        `Cannot verify the existing directory '${name}' before (re)creating it; ` +
        `refusing to overwrite to avoid orphaning data.`,
        { retryable: true, cause: e, path: opts?.path, publicKey: bytesToHex(ks.publicKey) }
      );
    }
    if (existing) {
      const d = existing.directory;
      const isNonEmpty = !isDirectoryEmpty(d);
      // `linkIfPresent` (repair) also links to an existing EMPTY directory: it is
      // already there, so republishing an identical empty blob would only burn a
      // revision. Ordinary creates keep recreating over an empty entry, which is
      // what makes delete->recreate work (delete leaves an empty entry behind).
      if (isNonEmpty || opts?.linkIfPresent) {
        dbg('DIRECTORY', '_createDirectory', 'Existing non-empty directory found - linking to it (no overwrite)', { name });
        return {
          link: {
            type: "mutable_registry_ed25519",
            publicKey: kp.publicKey.subarray(1),
          },
          ts_seconds: Math.floor(Date.now() / 1000),
        };
      }
      // Existing but empty (and loadable): safe to (re)create over it.
    }
    const existingEntry = existing?.entry;
    const revision = (existingEntry?.revision ?? 0) + 1;

    // Create + upload the empty directory blob (only now that we know it's safe).
    const emptyDir: DirV1 = {
      magic: "S5.pro",
      header: {},
      dirs: new Map(),
      files: new Map(),
    };
    const serialized = DirV1Serialiser.serialise(emptyDir);
    dbg('UPLOAD', '_createDirectory', 'Uploading empty directory blob...', { byteLength: serialized.length });
    const cid = await this.api.uploadBlob(new Blob([serialized as BlobPart]));
    dbg('UPLOAD', '_createDirectory', 'Upload complete', { cidHash: cid.hash });

    dbg('REVISION', '_createDirectory', 'Revision calculation', {
      name,
      existingRevision: existingEntry?.revision ?? 'none',
      usingRevision: revision
    });

    dbg('REGISTRY', '_createDirectory', 'Creating registry entry...', { revision });
    const entry = await createRegistryEntry(
      kp,
      cid.hash,
      revision,
      this.api.crypto
    );

    dbg('REGISTRY', '_createDirectory', 'Setting registry entry...');
    await this.api.registrySet(entry);
    // Invalidate the newly-written directory's key (ks.publicKey === kp.publicKey).
    this._dirMetaCache.delete(bytesToHex(ks.publicKey));
    dbg('REGISTRY', '_createDirectory', 'Registry entry set successfully');

    // Create DirRef pointing to the new directory with mutable registry link
    const dirRef: DirRef = {
      link: {
        type: "mutable_registry_ed25519",
        publicKey: kp.publicKey.subarray(1), // Remove multicodec prefix
      },
      ts_seconds: Math.floor(Date.now() / 1000),
    };

    dbg('DIRECTORY', '_createDirectory', 'SUCCESS', { name, revision });
    return dirRef;
  }
  async _deriveKeySetFromWriteKey(writeKey: Uint8Array): Promise<KeySet> {
    const publicKey = (await this.api.crypto.newKeyPairEd25519(writeKey))
      .publicKey;
    const encryptionKey = deriveHashInt(writeKey, 0x5e, this.api.crypto);
    return {
      publicKey: publicKey,
      writeKey: writeKey,
      encryptionKey: encryptionKey,
    };
  }

  /**
   * Resolve a directory URI to its key set by reading each parent. `fresh` reads every
   * ancestor past the 30 s directory cache: whether a parent links a child is exactly what
   * another tab may have just changed.
   */
  private async getKeySet(uri: string, opts?: { fresh?: boolean }): Promise<KeySet> {
    if (pathOfUri(uri) === "") {
      const url = new URL(uri);
      const cid = Multibase.decodeString(url.host);
      if (cid[0] != CID_TYPE_FS5_DIRECTORY)
        throw new Error("Invalid FS5 URI format");

      let writeKey: Uint8Array | undefined;

      if (url.username.length > 0) {
        if (url.username != "write") throw new Error("Invalid FS5 URI format");

        writeKey = Multibase.decodeString(url.password).subarray(1);
      }

      if (cid[1] == mkeyEd25519) {
        // TODO Verify that writeKey matches
        return {
          publicKey: cid.subarray(1),
          writeKey: writeKey,
          encryptionKey: undefined,
        };
      } else if (cid[1] == CID_TYPE_ENCRYPTED_MUTABLE) {
        const encryptionAlgorithm = cid[2];
        // TODO Verify that writeKey matches
        return {
          publicKey: cid.subarray(35),
          writeKey: writeKey,
          encryptionKey: cid.subarray(3, 35),
        };
      } else if (cid[1] == mhashBlake3Default) {
        return {
          publicKey: cid.subarray(1),
          writeKey: writeKey,
          encryptionKey: undefined,
        };
      }
    }
    const pathSegments = uri.split("/");
    const lastPathSegment = pathSegments[pathSegments.length - 1];
    const parentUri = uri.substring(0, uri.length - (lastPathSegment.length + 1));
    const parentKeySet = await this.getKeySet(parentUri, opts);
    // Attribute a load failure to the PARENT directory being read here — that is
    // the directory a consumer would repair, not the path originally requested.
    const parentLabel = this._pathLabelFromUri(parentUri);
    const parentDirectory = await this._getDirectoryMetadata(parentKeySet, {
      fresh: opts?.fresh,
      path: parentLabel,
      // A non-root parent was itself reached through a link, so it cannot be absent.
      requireEntry: parentLabel !== "",
    });

    // TODO Custom
    if (parentDirectory === undefined) {
      // The path, never the address: the address of a folder holds the root's write key and its
      // encryption key, and this text ends up in consoles and error trackers.
      throw pathNotFound(`Parent Directory of "${this._pathLabelFromUri(uri)}" does not exist`);
    }

    const dir = await this._getDirectoryFromDirectory(parentDirectory.directory, lastPathSegment);
    if (dir == undefined) {
      throw pathNotFound(`Directory "${this._pathLabelFromUri(uri)}" does not exist`);
    }
    let writeKey: Uint8Array | undefined;
    // Derive write key from parent's write key if available (mutable links only)
    if (dir.link.type === "mutable_registry_ed25519" && parentKeySet.writeKey) {
      writeKey = await this._deriveWriteKeyForChildDirectory(
        parentKeySet.writeKey,
        lastPathSegment
      );
    }
    let publicKey: Uint8Array;
    if (!isLinkLost(dir)) {
      publicKey = linkPublicKey(dir.link);
    } else if (writeKey) {
      // The address of a subfolder follows from its write key, so its owner does not need the link.
      publicKey = await this._addressOfChild(parentKeySet.writeKey!, lastPathSegment);
    } else {
      throw this._linkLost(lastPathSegment, this._pathLabelFromUri(uri));
    }

    const ks = {
      publicKey: publicKey,
      writeKey: writeKey,
      encryptionKey: undefined,
    };

    return ks;
  }

  /**
   * Logical path label for an `fs5://` write URI, used to attribute directory-load
   * failures (`S5DirectoryLoadError.path`) to the directory that actually failed: the path
   * the app used, so that `repairDirectory(err.path)` works for every name. The root is `""`.
   */
  private _pathLabelFromUri(uri: string): string {
    return pathOfUri(uri);
  }

  private async _preprocessLocalPath(path: string): Promise<string> {
    if (path.startsWith("fs5://")) return path;
    if (path === "" || path === "/") {
      // Root directory
      return await this._buildRootWriteURI();
    }
    if (`${path}/`.startsWith("home/")) {
      return `${await this._buildRootWriteURI()}/${path}`;
    }
    if (`${path}/`.startsWith("archive/")) {
      return `${await this._buildRootWriteURI()}/${path}`;
    }
    throw new Error("InvalidPathException");
  }

  private async _buildRootWriteURI(): Promise<string> {
    if (this.identity === undefined) throw new Error("No Identity");
    const filesystemRootKey = deriveHashInt(
      this.identity!.fsRootKey,
      1,
      this.api.crypto
    );

    const rootPublicKey = (
      await this.api.crypto.newKeyPairEd25519(filesystemRootKey)
    ).publicKey;

    const rootEncryptionKey = deriveHashInt(
      filesystemRootKey,
      1,
      this.api.crypto
    );

    const rootWriteKey = `u${base64UrlNoPaddingEncode(
      new Uint8Array([0x00, ...filesystemRootKey])
    )}`;

    const rootCID = this._buildEncryptedDirectoryCID(
      rootPublicKey,
      rootEncryptionKey
    );

    return `fs5://write:${rootWriteKey}@${base32
      .encode(rootCID)
      .replace(/=/g, "")
      .toLowerCase()}`;
  }

  /// publicKey: 33 bytes (with multicodec prefix byte)
  /// encryptionKey: 32 bytes
  private _buildEncryptedDirectoryCID(
    publicKey: Uint8Array,
    encryptionKey: Uint8Array
  ): Uint8Array {
    return new Uint8Array([
      CID_TYPE_FS5_DIRECTORY,
      CID_TYPE_ENCRYPTED_MUTABLE,
      ENCRYPTION_ALGORITHM_XCHACHA20POLY1305,
      ...encryptionKey,
      ...publicKey,
    ]);
  }

  /**
   * Where the tree of a large folder keeps its blobs. A failed download becomes the same typed
   * error as a folder blob that cannot be loaded, with the folder's path: a tree that is only
   * partly there must never pass for a folder with fewer entries.
   */
  private _treeBlobs(dir: DirV1, bypassCache?: boolean): TreeBlobs {
    const origin = this._origins.get(dir);
    return {
      path: origin?.path,
      encrypted: origin?.encrypted,
      uploadBlob: (blob) => this.api.uploadBlob(blob),
      downloadBlobAsBytes: async (hash) => {
        try {
          return await this._downloadDirectoryBlob(hash, bypassCache);
        } catch (e) {
          throw as404DirLoadError(e, "Part of the list of a large folder's entries", origin);
        }
      },
    };
  }

  /** The entries of a folder, for reading. Large folders that were opened are kept for a while. */
  private _entriesOf(dir: DirV1): Promise<FolderEntries> {
    if (!isLargeFolder(dir)) return FolderEntries.open(dir, this.api);
    let open = this._openFolders.get(dir);
    if (!open) {
      open = { entries: FolderEntries.open(dir, this._treeBlobs(dir)), count: 0 };
      const opened = open;
      open.entries.then(
        (entries) => {
          // One that could only be read in part is not kept: the rest may be back in a moment.
          if (entries.isIncomplete) this._openFolders.delete(dir);
          else opened.count = entries.count;
          this._trimOpenFolders();
        },
        () => this._openFolders.delete(dir)
      );
    }
    this._openFolders.delete(dir); // most recently used goes last
    this._openFolders.set(dir, open);
    return open.entries;
  }

  private _trimOpenFolders(): void {
    let total = 0;
    for (const { count } of this._openFolders.values()) total += count;
    for (const [dir, { count }] of this._openFolders) {
      if (total <= OPEN_FOLDERS_MAX_ENTRIES || this._openFolders.size === 1) return;
      this._openFolders.delete(dir);
      total -= count;
    }
  }

  /**
   * The entries of a folder that is about to be changed. `writeKey` is the folder's own; with it
   * the addresses of subfolders that beta.57 and earlier dropped are worked out again.
   */
  private _entriesForChange(dir: DirV1, writeKey: Uint8Array): Promise<FolderEntries> {
    return FolderEntries.open(dir, this._treeBlobs(dir), async (name) => (await this._addressOfChild(writeKey, name)).slice(1));
  }

  /**
   * The address of a subfolder whose link was dropped: it follows from the name it was created
   * with. Where half an emoji in that name was stored as `���`, it is that of the name with `�`.
   * There is a folder at only one of them, so that is looked up; otherwise the wrong address would
   * be stored, and the folder could not be reached any more.
   */
  private async _addressOfChild(parentWriteKey: Uint8Array, name: string): Promise<Uint8Array> {
    const addressOf = async (n: string) =>
      (await this.api.crypto.newKeyPairEd25519(await this._deriveWriteKeyForChildDirectory(parentWriteKey, n))).publicKey;
    const address = await addressOf(name);
    const before = name.replace(/\ufffd{3}/g, "\ufffd");
    if (before === name || (await this.api.registryGet(address, { requireAnswer: true }))) return address;
    const other = await addressOf(before);
    return (await this.api.registryGet(other, { requireAnswer: true })) ? other : address;
  }

  private _linkLost(name: string, path?: string): S5DirectoryLoadError {
    return new S5DirectoryLoadError(
      `The subfolder "${name}" is there, but its address was lost when the folder above it reached ` +
        `1,000 entries under an earlier release (beta.57 or before). The next save to that folder by ` +
        `its owner's updated app restores the address.`,
      { retryable: false, reason: "link-lost", path }
    );
  }

  /** What `getMetadata` says about a folder as a whole. */
  private async _describeFolder(dir: DirV1): Promise<Record<string, any>> {
    const oldestTimestamp = this._getOldestTimestamp(dir);
    const newestTimestamp = this._getNewestTimestamp(dir);
    const root = dir.header.sharding?.root;
    const { fileCount, directoryCount, savesMayBeLost } =
      dir.magic === MAGIC_LARGE_FOLDER && root?.fileCount !== undefined
        ? { ...root, fileCount: root.fileCount, directoryCount: root.totalEntries - root.fileCount }
        : await this._entriesOf(dir);
    return {
      fileCount,
      directoryCount,
      sharding: copyOf(dir.header.sharding),
      created: oldestTimestamp
        ? new Date(oldestTimestamp * 1000).toISOString()
        : undefined,
      modified: newestTimestamp
        ? new Date(newestTimestamp * 1000).toISOString()
        : undefined,
      ...(savesMayBeLost ? { savesMayBeLost: true } : {}),
    };
  }

  /**
   * Core directory-metadata fetch (two network round-trips, uncached). Returns an
   * internal `cacheable` flag so the caching wrapper can distinguish a genuine
   * directory (cacheable) from the synthetic empty dir returned on a blob-404
   * (NOT cacheable — the blob may simply be propagating). The no-entry path
   * returns `undefined` (a miss, also not cached).
   */
  private async _fetchDirectoryMetadata(
    ks: KeySet,
    opts?: { allowEmptyOn404?: boolean; path?: string; bypassBlobCache?: boolean }
  ): Promise<{ directory: DirV1; entry?: RegistryEntry; cacheable: boolean } | undefined> {
    dbg('FS5', '_getDirectoryMetadata', 'ENTER', { publicKey: ks.publicKey });

    let entry: RegistryEntry | undefined;

    let hash: Uint8Array;
    if (ks.publicKey[0] == mhashBlake3Default) {
      hash = ks.publicKey;
      dbg('FS5', '_getDirectoryMetadata', 'Using fixed hash (blake3)', { hash });
    } else {
      dbg('REGISTRY', '_getDirectoryMetadata', 'Fetching registry entry...');
      try {
        // Always ask for an answer: an empty read that could not reach ANY peer is not the
        // protocol's "absent" (it has no negative reply) — it is a guess, and guessing
        // "absent" is how an offline tab invents a new identity or an empty directory.
        entry = await this.api.registryGet(ks.publicKey, { requireAnswer: true });
      } catch (e) {
        if (!isS5RegistryUnavailableError(e)) throw e;
        throw new S5DirectoryLoadError(
          "Directory is unavailable: this node has no registry entry for it and no connected " +
          "peer could be asked. Retry once connected; refusing to treat it as absent or empty " +
          "(that would orphan existing data).",
          {
            retryable: true,
            reason: "registry-unavailable",
            cause: e,
            path: opts?.path,
            publicKey: bytesToHex(ks.publicKey),
          }
        );
      }

      if (entry === undefined) {
        dbg('FS5', '_getDirectoryMetadata', 'No registry entry found - returning undefined');
        return undefined;
      }

      dbg('REGISTRY', '_getDirectoryMetadata', 'Got registry entry', {
        revision: entry.revision,
        dataLength: entry.data?.length
      });

      const data = entry.data;
      // A COPY, not a view: the prefix byte is rewritten below and again inside the
      // download (S5Node sets it to 0x1f). On a view that rewrote `entry.data` itself, so the
      // same registry entry read differently depending on whether a download ran — which
      // made unchanged directories look changed to the fresh-read eviction check.
      if (data[0] == mhashBlake3 || data[0] == mhashBlake3Default) {
        hash = data.slice(0, 33);
      } else {
        hash = data.slice(2, 35);
      }
      hash[0] = mhashBlake3;
      dbg('FS5', '_getDirectoryMetadata', 'Extracted hash from entry', { hash });
    }

    // Handle 404/not found errors when blob doesn't exist
    let metadataBytes: Uint8Array;
    try {
      dbg('DOWNLOAD', '_getDirectoryMetadata', 'Downloading blob...');
      metadataBytes = await this._downloadDirectoryBlob(hash, opts?.bypassBlobCache);
      dbg('DOWNLOAD', '_getDirectoryMetadata', 'Downloaded blob', { byteLength: metadataBytes.length });
    } catch (error: any) {
      // Typed blob failures (beta.57) are classified by TYPE — their messages deliberately avoid
      // "not found". Unavailable ⇒ retryable; authoritative not-found ⇒ dangling, not retryable.
      if (!opts?.allowEmptyOn404) {
        const typed = blobFailureToDirLoadError(error, "Directory blob", {
          path: opts?.path,
          publicKey: bytesToHex(ks.publicKey),
        });
        if (typed) throw typed;
      }
      const message = error?.message?.toLowerCase() || '';
      dbgError('DOWNLOAD', '_getDirectoryMetadata', 'Download failed', error);

      if (message.includes('404') ||
          message.includes('not found') ||
          error?.status === 404) {
        // The registry entry exists (or we have a fixed content hash) but the
        // blob failed to download. This is overwhelmingly a TRANSIENT condition
        // (propagation lag, a GC race, a flaky peer) — NOT a genuinely empty
        // directory. Returning a synthetic empty dir here is what silently
        // orphaned entire subtrees: ensureIdentityInitialized saw home/archive
        // "missing" and re-published them empty at a valid next revision.
        //
        // So by default we throw a RETRYABLE error and let the caller (the
        // transaction retry loop, or the consumer's connect/read) retry. The
        // legacy "treat 404 as empty so a rewrite can proceed" behaviour is
        // preserved ONLY behind an explicit opt-in, off for init and all reads.
        if (opts?.allowEmptyOn404) {
          dbg('FS5', '_getDirectoryMetadata', '404 detected - allowEmptyOn404: returning empty directory with existing entry revision', {
            entryRevision: entry?.revision
          });
          return {
            directory: {
              magic: "S5.pro",
              header: {},
              dirs: new Map(),
              files: new Map(),
            },
            entry,  // Preserve registry entry for correct revision calculation
            cacheable: false,  // synthetic empty dir: blob may be propagating, don't pin it
          };
        }
        dbg('FS5', '_getDirectoryMetadata', '404 detected - throwing retryable load error', {
          entryRevision: entry?.revision
        });
        throw new S5DirectoryLoadError(
          "Directory blob is temporarily unavailable (404); this is likely a " +
          "transient propagation failure — retry. Refusing to treat it as an " +
          "empty directory (that would orphan existing data). If it never " +
          "recovers, repair this one directory explicitly with " +
          "fs.repairDirectory(err.path).",
          {
            retryable: true,
            reason: "blob-unavailable",
            cause: error,
            path: opts?.path,
            publicKey: bytesToHex(ks.publicKey),
          }
        );
      }
      throw error;
    }

    if (metadataBytes[0] == 0x8d) {
      if (ks.encryptionKey == undefined) {
        dbgError('FS5', '_getDirectoryMetadata', 'Encrypted blob but no encryption key');
        throw new Error("MissingEncryptionKey");
      }
      dbg('FS5', '_getDirectoryMetadata', 'Decrypting blob...');
      const decryptedMetadataBytes = await decryptMutableBytes(
        metadataBytes,
        ks.encryptionKey!,
        this.api.crypto
      );
      const directory = this._decodeFolder(decryptedMetadataBytes, ks, opts?.path);
      dbg('FS5', '_getDirectoryMetadata', 'SUCCESS (encrypted)', {
        fileCount: directory.files?.size,
        dirCount: directory.dirs?.size,
        entryRevision: entry?.revision
      });
      return { directory, entry, cacheable: true };
    } else {
      const directory = this._decodeFolder(metadataBytes, ks, opts?.path);
      dbg('FS5', '_getDirectoryMetadata', 'SUCCESS (unencrypted)', {
        fileCount: directory.files?.size,
        dirCount: directory.dirs?.size,
        entryRevision: entry?.revision
      });
      return { directory, entry, cacheable: true };
    }
  }

  private _decodeFolder(bytes: Uint8Array, ks: KeySet, path?: string): DirV1 {
    try {
      const directory = DirV1Serialiser.deserialise(bytes);
      this._origins.set(directory, { path, publicKey: bytesToHex(ks.publicKey), encrypted: ks.encryptionKey !== undefined });
      return directory;
    } catch (e) {
      throw isS5FolderFormatError(e) ? new S5FolderFormatError(e.detail, path) : e;
    }
  }

  /**
   * Read-through, promise-coalescing cache over `_fetchDirectoryMetadata`, keyed by
   * the directory's registry public key. Transparent to all callers (same return
   * type as before).
   *
   * - Coalescing: the cache slot is populated **synchronously, before the first
   *   `await`**, so N concurrent reads of the same uncached directory share ONE load.
   * - Success-only: misses (`undefined`), synthetic-404 empty dirs (`cacheable: false`),
   *   and rejected loads evict themselves so nothing stale is pinned.
   * - `{ fresh: true }` bypasses both the cache read and the cache write (used by the
   *   write path so each revision read is live).
   *
   * TTL note (stale-but-consistent): a cached parent's contents — including its
   * `sharding.root.cid` for HAMT directories — may be up to `_dirMetaTtlMs` stale for
   * *external* writers. HAMT nodes themselves are content-addressed and immutable, so
   * what is loaded downstream from a cached DirV1 stays consistent; the write path uses
   * `{ fresh: true }` to avoid acting on a stale revision.
   */
  private async _getDirectoryMetadata(
    ks: KeySet,
    opts?: {
      fresh?: boolean;
      allowEmptyOn404?: boolean;
      path?: string;
      requireEntry?: boolean;
      bypassBlobCache?: boolean;
    }
  ): Promise<{ directory: DirV1; entry?: RegistryEntry } | undefined> {
    const key = bytesToHex(ks.publicKey);

    if (!opts?.fresh) {
      const cached = this._dirMetaCache.get(key);
      if (cached && cached.expires > Date.now()) {
        return this._withRequiredEntry(cached.promise, ks, opts);
      }
    }

    const rawPromise = this._fetchDirectoryMetadata(ks, {
      allowEmptyOn404: opts?.allowEmptyOn404,
      path: opts?.path,
      bypassBlobCache: opts?.bypassBlobCache,
    });
    // Strip the internal `cacheable` flag before exposing to callers. A fresh read also
    // evicts a cached slot it has just proved stale — here, before any caller resumes, so a
    // default read issued after a fresh one can never see an older state (monotonic reads).
    const promise = rawPromise.then((res) => {
      if (opts?.fresh) this._evictIfChanged(key, ks, res);
      return res === undefined ? undefined : { directory: res.directory, entry: res.entry };
    });
    // Shield the shared/cached promise object so a rejected load (e.g. the
    // retryable 404 thrown by _fetchDirectoryMetadata) never trips Node's
    // unhandled-rejection detector via the *cached* reference. Live callers
    // still receive the rejection through their own `await promise`.
    promise.catch(() => {});

    if (!opts?.fresh) {
      // Populate synchronously (before any await) so concurrent readers coalesce.
      const slot: { promise: typeof promise; expires: number; settled?: string } = {
        promise,
        expires: Date.now() + this._dirMetaTtlMs,
      };
      this._dirMetaCache.set(key, slot);
      if (this._dirMetaCache.size > 100) this._cleanupDirMetaCache();
      rawPromise.then(
        (res) => { if (res !== undefined) slot.settled = entryFingerprint(res.entry); },
        () => {}
      );
      // Evict misses / synthetic-404 / rejections — but only if this slot is still ours.
      const evictIfStale = () => {
        if (this._dirMetaCache.get(key)?.promise === promise) {
          this._dirMetaCache.delete(key);
        }
      };
      rawPromise.then(
        (res) => { if (res === undefined || res.cacheable === false) evictIfStale(); },
        () => evictIfStale()
      );
    }

    return this._withRequiredEntry(promise, ks, opts);
  }

  /**
   * `requireEntry`: the caller reached this directory through its parent's `DirRef`, and
   * `_createDirectory` publishes a directory's registry entry BEFORE its parent links it — so
   * a linked directory cannot be genuinely absent. A miss here is "unavailable" (propagation,
   * a lost broadcast), never "empty": treating it as empty is what rebuilt linked directories
   * at revision 1 over their real contents.
   *
   * Applied per caller AFTER the (possibly shared, coalesced) load, so a caller without
   * `requireEntry` sharing the same in-flight promise keeps its own semantics.
   */
  private _withRequiredEntry(
    promise: Promise<{ directory: DirV1; entry?: RegistryEntry } | undefined>,
    ks: KeySet,
    opts?: { path?: string; requireEntry?: boolean }
  ): Promise<{ directory: DirV1; entry?: RegistryEntry } | undefined> {
    return promise.then((res) => {
      if (res !== undefined) {
        // A cached folder may have been loaded by a reader who did not know its path.
        const origin = this._origins.get(res.directory);
        if (origin && opts?.path !== undefined) origin.path = opts.path;
        return res;
      }
      if (!opts?.requireEntry) return undefined;
      // Wording: must not read as certain absence (`does not exist` / `Path not found`)
      // nor as a create race (`same name`) — consumers and the parent walk parse those.
      throw new S5DirectoryLoadError(
        "Linked directory is unavailable: its parent links it (so it was published), but " +
        "this node has no registry entry for it and no peer supplied one — likely a " +
        "propagation delay; retry. Refusing to treat it as empty (that would orphan existing data).",
        {
          retryable: true,
          reason: "entry-unavailable",
          path: opts.path,
          publicKey: bytesToHex(ks.publicKey),
        }
      );
    });
  }

  /**
   * After a fresh read of `key`, drop the cached slot iff it is not known to hold the same
   * registry entry: still in flight, or settled on a different revision/data. Unchanged
   * directories stay cached — writes resolve their whole path fresh (beta.56), and dropping
   * every unchanged ancestor on every write would undo the cache (beta.49: "a write evicts
   * only its own directory key"). Deleting is always safe; it only costs a re-fetch.
   */
  private _evictIfChanged(
    key: string,
    ks: KeySet,
    res: { entry?: RegistryEntry } | undefined
  ): void {
    if (ks.publicKey[0] == mhashBlake3Default) return; // content-addressed: immutable
    const slot = this._dirMetaCache.get(key);
    if (!slot) return;
    const fresh = res === undefined ? undefined : entryFingerprint(res.entry);
    if (slot.settled === undefined || slot.settled !== fresh) {
      this._dirMetaCache.delete(key);
    }
  }

  /**
   * Download a directory blob through the content-addressed cache (see `_dirBlobCache`).
   * Concurrent downloads of one blob share a single request. The caller gets exactly what the
   * API returned; the cache keeps its own copy and hands out copies, so no caller can mutate
   * a cached blob.
   */
  private async _downloadDirectoryBlob(hash: Uint8Array, bypassCache?: boolean): Promise<Uint8Array> {
    // Key by the 32-byte digest: byte 0 (the multihash type) is rewritten in place along the
    // download path (`hash[0] = mhashBlake3` above, and again in S5Node); the digest never is.
    const digest = bytesToHex(hash.subarray(1, 33));
    if (!bypassCache) {
      const hit = this._dirBlobCache.get(digest);
      if (hit !== undefined) {
        this._dirBlobCache.delete(digest); // LRU: most recently used goes last
        this._dirBlobCache.set(digest, hit);
        return hit.slice();
      }
      const pending = this._dirBlobDownloads.get(digest);
      if (pending !== undefined) return (await pending).slice();
    }

    // The options object only when set: a bare S5Node is FS5's api without an identity.
    const download = bypassCache
      ? this.api.downloadBlobAsBytes(hash, { bypassCache: true })
      : this.api.downloadBlobAsBytes(hash);
    if (!bypassCache) this._dirBlobDownloads.set(digest, download);
    try {
      const bytes = await download;
      this._rememberDirectoryBlob(digest, bytes);
      return bytes;
    } finally {
      if (this._dirBlobDownloads.get(digest) === download) this._dirBlobDownloads.delete(digest);
    }
  }

  private _rememberDirectoryBlob(digest: string, bytes: Uint8Array): void {
    if (bytes.length > DIR_BLOB_CACHE_MAX_ENTRY_BYTES || this._dirBlobCache.has(digest)) return;
    this._dirBlobCache.set(digest, bytes.slice());
    this._dirBlobCacheBytes += bytes.length;
    for (const [oldest, old] of this._dirBlobCache) {
      if (this._dirBlobCacheBytes <= DIR_BLOB_CACHE_MAX_BYTES) break;
      this._dirBlobCache.delete(oldest);
      this._dirBlobCacheBytes -= old.length;
    }
  }

  /** Remove expired entries from the directory-metadata cache (mirror of registry.ts cleanup). */
  private _cleanupDirMetaCache(): void {
    const now = Date.now();
    for (const [k, v] of this._dirMetaCache) {
      if (v.expires <= now) this._dirMetaCache.delete(k);
    }
  }

  // Phase 2 helper methods

  /**
   * Encode cursor data to a base64url string
   * @param data Cursor data to encode
   * @returns Base64url-encoded cursor string
   */
  private _encodeCursor(data: CursorData): string {
    const encoded = encodeS5(data);
    return base64UrlNoPaddingEncode(encoded);
  }

  /**
   * Parse a cursor string back to cursor data
   * @param cursor Base64url-encoded cursor string
   * @returns Decoded cursor data
   */
  private _parseCursor(cursor: string): CursorData {
    if (!cursor || cursor.length === 0) {
      throw new Error("Cursor cannot be empty");
    }

    try {
      const decoded = base64UrlNoPaddingDecode(cursor);
      const data = decodeS5(decoded);

      // Validate cursor data - check if it has the expected properties
      if (!data || typeof data !== "object") {
        throw new Error("Invalid cursor structure");
      }

      let position: string;
      let type: "file" | "directory";
      let timestamp: number | undefined;
      let path: number[] | undefined;

      // Handle both Map and plain object formats
      if (data instanceof Map) {
        position = data.get("position");
        type = data.get("type");
        timestamp = data.get("timestamp");
        path = data.get("path");
      } else {
        const cursorData = data as any;
        position = cursorData.position;
        type = cursorData.type;
        timestamp = cursorData.timestamp;
        path = cursorData.path;
      }

      if (
        typeof position !== "string" ||
        (type !== "file" && type !== "directory")
      ) {
        throw new Error("Invalid cursor structure");
      }

      return {
        position,
        type,
        timestamp,
        ...(path ? { path } : {}),
      };
    } catch (e) {
      throw new Error(`Failed to parse cursor: ${e}`);
    }
  }

  /**
   * Is the directory at `path` empty? Read FRESH: this decides a delete, and another tab may have
   * just added a child. One that cannot be loaded right now throws, it is never "empty".
   */
  private async _isEmptyForDelete(path: string): Promise<boolean> {
    const dir = await this._loadDirectory(path, { fresh: true });
    if (!dir) return false;
    // A folder in the old form stayed "large" even without a single entry.
    return isLargeFolder(dir) ? (await this._entriesOf(dir)).count === 0 : isDirectoryEmpty(dir);
  }

  /**
   * Load a directory at the specified path
   * @param path Path to the directory (e.g., "home/docs")
   * @returns The DirV1 object or undefined if not found
   */
  private async _loadDirectory(
    path: string,
    opts?: { fresh?: boolean }
  ): Promise<DirV1 | undefined> {
    const preprocessedPath = await this._preprocessLocalPath(path);
    const ks = await this.getKeySet(preprocessedPath, { fresh: opts?.fresh });
    const label = this._pathLabelFromUri(preprocessedPath);
    const metadata = await this._getDirectoryMetadata(ks, {
      fresh: opts?.fresh,
      path: label,
      // Every non-root directory was reached through its parent's link (getKeySet).
      requireEntry: label !== "",
    });
    return metadata?.directory;
  }

  /**
   * Update a directory at the specified path
   * @param path Path to the directory
   * @param updater Function to update the directory
   */
  /**
   * Apply `updater` to the directory at `path`.
   *
   * Transaction-first (beta.56): run the transaction — its key-set resolution is fresh —
   * and only if resolution reports that a directory on the path does not exist, create the
   * missing directories and transact again. Resolution failures are thrown before the
   * updater runs, while the updater's own errors come back inside the result, so the updater
   * can never run twice. (The old shape walked and re-resolved every prefix from the root
   * on every write: O(depth²) directory reads, affordable only through a cache that another
   * tab can make stale.)
   *
   * `createParents: false` (used by `delete`): a missing directory on the path means there
   * is nothing to update — return without writing anything, after calling `onParentMissing`
   * (the updater may have run before, in an attempt whose save was refused).
   */
  private async _updateDirectory(
    path: string,
    updater: DirectoryTransactionFunction,
    opts?: { createParents?: boolean; onParentMissing?: () => void }
  ): Promise<void> {
    dbg('FS5', '_updateDirectory', 'ENTER', { path });
    const preprocessedPath = await this._preprocessLocalPath(path || "home");

    let result: DirectoryTransactionResult;
    try {
      result = await this.runTransactionOnDirectory(preprocessedPath, updater);
    } catch (e) {
      if (!isPathResolutionMiss(e)) throw e;
      if (opts?.createParents === false) {
        dbg('FS5', '_updateDirectory', 'A directory on the path does not exist - nothing to update', { path });
        opts.onParentMissing?.();
        return;
      }
      await this._createMissingDirectories(path);
      result = await this.runTransactionOnDirectory(preprocessedPath, updater);
    }

    dbg('FS5', '_updateDirectory', 'Transaction complete, unwrapping result...', {
      resultType: result.type
    });
    result.unwrap();
    dbg('FS5', '_updateDirectory', 'SUCCESS', { path });
  }

  /** Create every missing directory along `path` (reads fresh; see `_updateDirectory`). */
  private async _createMissingDirectories(path: string): Promise<void> {
    // Create intermediate directories if needed
    const segments = path.split("/").filter((s) => s);
    dbg('FS5', '_updateDirectory', 'Path segments', { segments, count: segments.length });

    // First ensure all parent directories exist
    for (let i = 1; i <= segments.length; i++) {
      const currentPath = segments.slice(0, i).join("/");
      const parentPath = segments.slice(0, i - 1).join("/") || "";
      const dirName = segments[i - 1];

      dbg('FS5', '_updateDirectory', `Checking segment ${i}/${segments.length}`, {
        currentPath,
        parentPath,
        dirName
      });

      // Check if this directory exists
      try {
        dbg('FS5', '_updateDirectory', 'Loading directory to check existence...', { currentPath });
        // Fresh: this walk decides what to CREATE, so it must not trust a cached parent.
        const dir = await this._loadDirectory(currentPath, { fresh: true });
        if (!dir) {
          // Create this directory
          dbg('DIRECTORY', '_updateDirectory', 'Directory missing - creating', {
            currentPath,
            parentPath,
            dirName
          });
          try {
            await this.createDirectory(parentPath, dirName);
            dbg('DIRECTORY', '_updateDirectory', 'Directory created', { currentPath });
          } catch (createError: any) {
            // Ignore "same name" (race condition) and "does not exist" (parent will be created in next iteration).
            // unwrap() throws the underlying error directly, so the message is on
            // createError.message; the .e fallbacks are kept defensively. A typed
            // S5DirectoryLoadError (e.g. a transient 404) matches neither phrase and
            // is correctly re-thrown to the caller.
            const errorStr = createError?.message || createError?.e?.message || createError?.e || createError?.toString?.() || '';
            // "same name": a concurrent create won (fine). A typed path miss: the parent is created
            // in the next iteration. Anything else — including an unrelated error that merely
            // says "does not exist" — is a real failure.
            if (!errorStr.toString().includes('same name') && !isPathResolutionMiss(createError)) {
              throw createError;
            }
            dbg('DIRECTORY', '_updateDirectory', 'Directory creation deferred or already exists', { currentPath });
          }
        } else {
          dbg('FS5', '_updateDirectory', 'Directory exists', { currentPath });
        }
      } catch (error: any) {
        // A directory that exists but cannot be loaded right now is NOT missing: creating
        // it can only fail ("same name") or, worse, decide from a guess. Surface it.
        if (isS5DirectoryLoadError(error) || isS5FolderFormatError(error)) throw error;
        // Directory might not exist, try to create it
        dbg('DIRECTORY', '_updateDirectory', 'Error loading directory - attempting create', {
          currentPath,
          parentPath,
          dirName,
          error: error?.message
        });
        try {
          await this.createDirectory(parentPath, dirName);
          dbg('DIRECTORY', '_updateDirectory', 'Directory created after error', { currentPath });
        } catch (createError: any) {
          // Ignore "same name" (race condition) and "does not exist" (parent will be created in next iteration)
          // DirectoryTransactionResult stores error in .e, not .message
          const errorStr = createError?.message || createError?.e?.message || createError?.e || createError?.toString?.() || '';
          // "same name": a concurrent create won (fine). A typed path miss: the parent is created
          // in the next iteration. Anything else — including an unrelated error that merely
          // says "does not exist" — is a real failure.
          if (!errorStr.toString().includes('same name') && !isPathResolutionMiss(createError)) {
            throw createError;
          }
          dbg('DIRECTORY', '_updateDirectory', 'Directory creation deferred or already exists', { currentPath });
        }
      }
    }

  }

  /**
   * Get the oldest timestamp from all files and subdirectories in a directory
   * @param dir Directory to scan
   * @returns Oldest timestamp in seconds, or undefined if no timestamps found
   */
  private _getOldestTimestamp(dir: DirV1): number | undefined {
    let oldest: number | undefined;

    // Check all files
    for (const [_, file] of dir.files) {
      if (file.timestamp && (!oldest || file.timestamp < oldest)) {
        oldest = file.timestamp;
      }
    }

    // Check all subdirectories
    for (const [_, subdir] of dir.dirs) {
      if (subdir.ts_seconds && (!oldest || subdir.ts_seconds < oldest)) {
        oldest = subdir.ts_seconds;
      }
    }

    return oldest;
  }

  /**
   * Get the newest timestamp from all files and subdirectories in a directory
   * @param dir Directory to scan
   * @returns Newest timestamp in seconds, or undefined if no timestamps found
   */
  private _getNewestTimestamp(dir: DirV1): number | undefined {
    let newest: number | undefined;

    // Check all files
    for (const [_, file] of dir.files) {
      if (file.timestamp && (!newest || file.timestamp > newest)) {
        newest = file.timestamp;
      }
    }

    // Check all subdirectories
    for (const [_, subdir] of dir.dirs) {
      if (subdir.ts_seconds && (!newest || subdir.ts_seconds > newest)) {
        newest = subdir.ts_seconds;
      }
    }

    return newest;
  }

  /**
   * Extract detailed metadata from a FileRef
   * @param file FileRef to extract metadata from
   * @returns Metadata object with all file properties
   */
  private _extractFileMetadata(file: FileRef): Record<string, any> {
    const metadata: Record<string, any> = {
      size: Number(file.size),
      mediaType: file.media_type || "application/octet-stream",
      timestamp: file.timestamp
        ? new Date(file.timestamp * 1000).toISOString()
        : undefined,
      custom: file.extra ? copyOf(Object.fromEntries(file.extra)) : undefined,
    };

    // Add optional fields if present
    if (file.locations && file.locations.length > 0) {
      metadata.locations = copyOf(file.locations);
    }

    if (file.prev) {
      metadata.hasHistory = true;
    }

    return metadata;
  }

  /**
   * Extract metadata from a DirRef
   * @param dir DirRef to extract metadata from
   * @returns Metadata object with directory properties
   */
  private _extractDirMetadata(dir: DirRef): Record<string, any> {
    return {
      timestamp: dir.ts_seconds
        ? new Date(dir.ts_seconds * 1000).toISOString()
        : undefined,
      extra: dir.extra,
    };
  }

  /** The entry of a file in a loaded folder, whatever the folder's size. */
  private async _getFileFromDirectory(dir: DirV1, fileName: string): Promise<FileRef | undefined> {
    return (await (await this._entriesOf(dir)).get(`f:${fileName}`)) as FileRef | undefined;
  }

  /** The entry of a subfolder in a loaded folder. Its address may be lost: see `isLinkLost`. */
  private async _getDirectoryFromDirectory(dir: DirV1, dirName: string): Promise<DirRef | undefined> {
    return (await (await this._entriesOf(dir)).get(`d:${dirName}`)) as DirRef | undefined;
  }

  // Phase 6.3: Media Extensions

  /**
   * Upload an image with automatic metadata extraction and thumbnail generation
   */
  async putImage(
    path: string,
    blob: Blob,
    options: import('./media-types.js').PutImageOptions = {}
  ): Promise<import('./media-types.js').ImageReference> {
    const { FS5MediaExtensions } = await import('./media-extensions.js');
    const mediaExt = new FS5MediaExtensions(this);
    return mediaExt.putImage(path, blob, options);
  }

  /**
   * Get a thumbnail for an image, generating on-demand if needed
   */
  async getThumbnail(
    path: string,
    options?: import('./media-types.js').GetThumbnailOptions
  ): Promise<Blob> {
    const { FS5MediaExtensions } = await import('./media-extensions.js');
    const mediaExt = new FS5MediaExtensions(this);
    return mediaExt.getThumbnail(path, options);
  }

  /**
   * Get metadata for an image
   */
  async getImageMetadata(path: string): Promise<import('../media/types.js').ImageMetadata> {
    const { FS5MediaExtensions } = await import('./media-extensions.js');
    const mediaExt = new FS5MediaExtensions(this);
    return mediaExt.getImageMetadata(path);
  }

  /**
   * Create an image gallery by uploading multiple images
   */
  async createImageGallery(
    galleryPath: string,
    images: import('./media-types.js').ImageUpload[],
    options?: import('./media-types.js').CreateImageGalleryOptions
  ): Promise<import('./media-types.js').ImageReference[]> {
    const { FS5MediaExtensions } = await import('./media-extensions.js');
    const mediaExt = new FS5MediaExtensions(this);
    return mediaExt.createImageGallery(galleryPath, images, options);
  }

  /**
   * Get the 32-byte Ed25519 public key for a directory's registry entry.
   * Requires initialized identity.
   */
  async getPublicDirectoryKey(path: string): Promise<Uint8Array> {
    const normalized = normalizePath(path);
    const uri = await this._preprocessLocalPath(normalized);
    const ks = await this.getKeySet(uri);
    if (ks.publicKey[0] !== mkeyEd25519) {
      throw new Error("Directory does not use Ed25519 registry key");
    }
    dbg('FS5', 'getPublicDirectoryKey', normalized, { keyLength: ks.publicKey.length - 1 });
    return ks.publicKey.subarray(1);
  }

  /**
   * Read file content from another user's unencrypted public directory.
   * Does not require identity — only uses this.api.
   */
  async readFromPublicDirectory(
    remotePubKey: Uint8Array,
    subpath: string
  ): Promise<Uint8Array | undefined> {
    if (remotePubKey.length !== 32) {
      throw new Error("remotePubKey must be exactly 32 bytes");
    }

    const segments = subpath.split("/").filter(s => s);
    if (segments.length === 0) return undefined;

    dbg('FS5', 'readFromPublicDirectory', 'ENTER', { segments });

    // Construct root KeySet from remote public key
    let ks: KeySet = {
      publicKey: concatBytes(new Uint8Array([mkeyEd25519]), remotePubKey),
      writeKey: undefined,
      encryptionKey: undefined,
    };

    // Load root directory
    let dirResult: { directory: DirV1; entry?: any } | undefined;
    try {
      dirResult = await this._getDirectoryMetadata(ks);
    } catch (e: any) {
      if (e.message === "MissingEncryptionKey" || isRegistryUnavailableLoad(e)) return undefined;
      throw e;
    }
    if (!dirResult) return undefined;

    let dir = dirResult.directory;

    // Traverse directory segments (all except last)
    for (let i = 0; i < segments.length - 1; i++) {
      const dirRef = await this._getDirectoryFromDirectory(dir, segments[i]);
      if (!dirRef) return undefined;
      if (isLinkLost(dirRef)) throw this._linkLost(segments[i]);

      // Construct child KeySet from DirRef link
      if (dirRef.link.type === 'mutable_registry_ed25519' && dirRef.link.publicKey) {
        ks = {
          publicKey: concatBytes(new Uint8Array([mkeyEd25519]), dirRef.link.publicKey),
          writeKey: undefined,
          encryptionKey: undefined,
        };
      } else if (dirRef.link.type === 'fixed_hash_blake3' && dirRef.link.hash) {
        ks = {
          publicKey: concatBytes(new Uint8Array([mhashBlake3Default]), dirRef.link.hash),
          writeKey: undefined,
          encryptionKey: undefined,
        };
      } else {
        return undefined;
      }

      try {
        dirResult = await this._getDirectoryMetadata(ks);
      } catch (e: any) {
        if (e.message === "MissingEncryptionKey" || isRegistryUnavailableLoad(e)) return undefined;
        throw e;
      }
      if (!dirResult) return undefined;
      dir = dirResult.directory;
    }

    // Final segment: look up the file
    const fileName = segments[segments.length - 1];
    const fileRef = await this._getFileFromDirectory(dir, fileName);
    if (!fileRef) return undefined;

    // Skip encrypted files — viewer can't decrypt
    if (fileRef.extra && fileRef.extra.has('encryption')) return undefined;

    // Download file blob
    try {
      const data = await this.api.downloadBlobAsBytes(
        concatBytes(new Uint8Array([MULTIHASH_BLAKE3]), fileRef.hash)
      );
      if (isLargeFolder(dir) && detailsLost(fileRef) && hasEncryptedLength(data.length, Number(fileRef.size))) {
        return undefined; // encrypted, though its entry no longer says so
      }
      dbg('FS5', 'readFromPublicDirectory', 'SUCCESS', { size: data.length });
      return data;
    } catch (e: any) {
      // The directory holds this file, so a missing content blob is NOT an absent file:
      // surface it typed (beta.57) — retryable when unavailable, 'blob-not-found' when every
      // portal said so — instead of the old `undefined`.
      throw as404DirLoadError(e, "file-content blob");
    }
  }

  /**
   * Get the 32-byte Ed25519 registry pubkey for a directory path under
   * another user's public directory. Does not require identity.
   * Returns the pubkey without multicodec prefix, ready for registryListen(pk).
   */
  async getPublicDirectoryKeyFrom(
    remotePubKey: Uint8Array,
    subpath: string
  ): Promise<Uint8Array | undefined> {
    if (remotePubKey.length !== 32) {
      throw new Error("remotePubKey must be exactly 32 bytes");
    }
    const segments = subpath.split("/").filter(s => s);
    if (segments.length === 0) return remotePubKey.slice();

    dbg('FS5', 'getPublicDirectoryKeyFrom', 'ENTER', { subpath });

    let ks: KeySet = {
      publicKey: concatBytes(new Uint8Array([mkeyEd25519]), remotePubKey),
      writeKey: undefined,
      encryptionKey: undefined,
    };

    const loadDir = async (): Promise<DirV1 | undefined> => {
      try {
        const r = await this._getDirectoryMetadata(ks);
        return r?.directory;
      } catch (e: any) {
        if (e.message === "MissingEncryptionKey" || isRegistryUnavailableLoad(e)) return undefined;
        throw e;
      }
    };

    let dir = await loadDir();
    if (!dir) return undefined;

    for (let i = 0; i < segments.length - 1; i++) {
      const dirRef = await this._getDirectoryFromDirectory(dir, segments[i]);
      if (dirRef && isLinkLost(dirRef)) throw this._linkLost(segments[i]);
      if (!dirRef || dirRef.link.type !== 'mutable_registry_ed25519' || !dirRef.link.publicKey) {
        return undefined;
      }
      ks = {
        publicKey: concatBytes(new Uint8Array([mkeyEd25519]), dirRef.link.publicKey),
        writeKey: undefined,
        encryptionKey: undefined,
      };
      const next = await loadDir();
      if (!next) return undefined;
      dir = next;
    }

    const finalRef = await this._getDirectoryFromDirectory(dir, segments[segments.length - 1]);
    if (finalRef && isLinkLost(finalRef)) throw this._linkLost(segments[segments.length - 1]);
    if (!finalRef || finalRef.link.type !== 'mutable_registry_ed25519' || !finalRef.link.publicKey) {
      return undefined;
    }
    dbg('FS5', 'getPublicDirectoryKeyFrom', 'SUCCESS', { keyLength: 32 });
    return finalRef.link.publicKey.slice();
  }
}
interface KeySet {
  // has multicodec prefix
  publicKey: Uint8Array;

  // do NOT have multicodec prefix
  writeKey?: Uint8Array;
  encryptionKey?: Uint8Array;
}

enum DirectoryTransactionResultType {
  Ok = "ok",
  Error = "error",
  NotModified = "notModified",
}

class DirectoryTransactionResult extends Error {
  readonly type: DirectoryTransactionResultType;
  readonly e?: any;

  constructor(type: DirectoryTransactionResultType, e?: any) {
    super();
    this.type = type;
    this.e = e;
  }

  unwrap(): void {
    if (this.type === DirectoryTransactionResultType.Error) {
      // Throw the underlying error (preserving its type — incl. the `code` /
      // `retryable` on S5DirectoryLoadError — and its real message) rather than
      // the opaque empty-message wrapper. This makes write paths
      // (put/delete/createDirectory/createFile) reject with the SAME typed error
      // reads already throw, so `isS5DirectoryLoadError(err)` / `err.retryable`
      // work uniformly. The internal `_updateDirectory` existence-loop catch
      // classifies on `.message` (matched below), which is unaffected.
      throw this.e ?? this;
    }
  }

  toString(): string {
    if (this.type === DirectoryTransactionResultType.Error) {
      return `DirectoryTransactionException: ${this.e}`;
    }
    return `${this.type}`;
  }
}
