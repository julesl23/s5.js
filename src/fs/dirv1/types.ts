// DirV1 types. Field numbers as in s5-rs of June 2025 (0cf42fa); s5-rs has used others since August 2025.

export interface FileRef {
  hash: Uint8Array; // 32 bytes
  size: number | bigint;
  media_type?: string;
  timestamp?: number;
  timestamp_subsec_nanos?: number;
  locations?: BlobLocation[];
  hash_type?: number;
  extra?: Map<string, any>;
  prev?: FileRef;
}

export interface DirLink {
  type: 'fixed_hash_blake3' | 'resolver_registry' | 'mutable_registry_ed25519';
  hash?: Uint8Array; // 32 bytes - for fixed_hash_blake3 and resolver_registry
  publicKey?: Uint8Array; // 32 bytes - for mutable_registry_ed25519
}

export interface DirRef {
  link: DirLink;
  ts_seconds?: number;
  ts_nanos?: number;
  extra?: Map<string, any>;
}

/**
 * HAMT sharding configuration for large directories
 */
export interface HAMTShardingConfig {
  type: "hamt";
  config: {
    bitsPerLevel: number;      // Default: 5 (32-way branching)
    maxInlineEntries: number;  // Default: 1000 (trigger point)
    hashFunction: 0 | 1;       // 0=xxhash64, 1=blake3
  };
  root?: {
    cid: Uint8Array;          // Root HAMT node CID
    totalEntries: number;      // Total entries in HAMT
    depth: number;            // Levels below the root (never lowered by deletions)
    fileCount?: number;       // How many of the entries are files (since beta.58)
    savesMayBeLost?: boolean; // beta.57 or earlier may have lost saves here (since beta.58)
  };
}

/**
 * Directory header with optional extensions
 */
export interface DirHeader {
  sharding?: HAMTShardingConfig;
  [key: string]: any;  // Allow other extensions
}

export interface DirV1 {
  magic: string; // "S5.pro", or "S5.pro/hamt2" when the entries are kept in a tree
  header: DirHeader;
  dirs: Map<string, DirRef>;
  files: Map<string, FileRef>;
}

// CBOR integer keys for FileRef
export const FILE_REF_KEYS = {
  HASH: 3,
  SIZE: 4,
  MEDIA_TYPE: 6,
  TIMESTAMP: 7,
  TIMESTAMP_SUBSEC_NANOS: 8,
  LOCATIONS: 9,
  HASH_TYPE: 22,
  PREV: 23
} as const;

// CBOR integer keys for DirRef
export const DIR_REF_KEYS = {
  LINK: 2,
  TS_SECONDS: 7,
  TS_NANOS: 8
} as const;

// DirLink type bytes
export const DIR_LINK_TYPES = {
  FIXED_HASH_BLAKE3: 0x1e,
  RESOLVER_REGISTRY: 0xed
} as const;

// BlobLocation types
export type BlobLocation = 
  | { type: 'identity'; data: Uint8Array }
  | { type: 'http'; url: string }
  | { type: 'multihash_sha1'; hash: Uint8Array }
  | { type: 'multihash_sha2_256'; hash: Uint8Array }
  | { type: 'multihash_blake3'; hash: Uint8Array }
  | { type: 'multihash_md5'; hash: Uint8Array };

// BlobLocation CBOR tags
export const BLOB_LOCATION_TAGS = {
  IDENTITY: 0,
  HTTP: 1,
  SHA1: 0x11,
  SHA256: 0x12,
  BLAKE3: 0x1e,
  MD5: 0xd5
} as const;

// Phase 2 types
export interface PutOptions {
  mediaType?: string;
  timestamp?: number;
  encryption?: {
    algorithm: 'xchacha20-poly1305';
    key?: Uint8Array;  // If not provided, will be auto-generated
  };
}

export interface ListResult {
  name: string;
  type: 'file' | 'directory';
  size?: number;
  mediaType?: string;
  timestamp?: number;
  cursor?: string;
  /**
   * The folder reached 1,000 entries under beta.57 or earlier, which dropped this entry's time and
   * media type. `mediaType` is then a guess from the file extension. An encrypted file has lost its
   * key as well: `get` answers with `S5FileKeyLostError`. Saving the file again completes it.
   */
  detailsLost?: boolean;
}

export interface GetOptions {
  defaultMediaType?: string;
  /**
   * Bypass the 30 s directory cache for EVERY directory read this call makes (the whole
   * path, not just the last directory), so the result reflects the latest registry entries.
   * Use it when another tab or device may have just changed the tree and the answer must
   * be certain — e.g. treating `Directory "…" does not exist` as a real absence.
   */
  fresh?: boolean;
}

export interface ListOptions {
  limit?: number;
  cursor?: string;
  /** Bypass the directory cache for every directory read in this call (see `GetOptions.fresh`). */
  fresh?: boolean;
  // filter?: (item: ListResult) => boolean; // Reserved for future
}

// Internal cursor data structure
export interface CursorData {
  position: string; // Current position (name of last item)
  type: 'file' | 'directory'; // Type of last item
  timestamp?: number; // For stability checks
  path?: number[]; // Marks a cursor of a large folder (its entries have another order)
}