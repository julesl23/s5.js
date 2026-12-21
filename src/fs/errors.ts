/**
 * Typed filesystem errors.
 *
 * The directory-load contract (added with the ensureIdentityInitialized
 * data-loss fix, refined in beta.56): a directory that *cannot be loaded right
 * now* must be clearly distinguishable from a directory that is *genuinely absent*.
 *
 * - Genuinely absent: the (freshly read) parent does not link it →
 *   `Directory "…" does not exist`, or `undefined` from `get`/`getMetadata` for a
 *   name the parent does not hold. A root with no registry entry (a new identity)
 *   is also absent — when a peer was asked and none had it.
 * - Dangling (beta.57) → `S5DirectoryLoadError` with `retryable === false` and
 *   `reason: 'blob-not-found'`: every configured portal answered its authoritative
 *   "not stored here" for the blob. Repair it (`repairDirectory`) or re-upload; do not retry.
 * - Unavailable → `S5DirectoryLoadError` with `retryable === true`, and a `reason`:
 *   - `'blob-unavailable'`: the registry entry exists but the blob 404s / fails
 *     to download;
 *   - `'registry-unavailable'`: no local entry and no connected peer could even be
 *     asked (the protocol has no negative reply, so this is not an answer);
 *   - `'entry-unavailable'`: the parent LINKS this directory (so it was published —
 *     `_createDirectory` writes the entry before the parent links it) but its
 *     registry entry cannot be found. Before beta.56 this read as "absent/empty".
 *   Consumers MUST treat all of these as "retry with backoff", NEVER as "empty".
 *   Treating a transient failure as an empty directory is what silently orphaned
 *   entire user subtrees — the root would re-publish `home`/`archive` as empty at a
 *   valid next revision. None of their messages uses the certain-absence wording
 *   (`does not exist`, `Path not found`).
 * - Structurally incomplete (e.g. a root that exists but is missing
 *   `home`/`archive`, with no transient failure involved): throw
 *   `S5DirectoryLoadError` with `retryable === false`. Retrying cannot fix this;
 *   it needs an explicit, opt-in repair (see `FS5.ensureIdentityInitialized`).
 */
import { isS5BlobNotFoundError, isS5BlobUnavailableError } from "../identity/errors.js";
import type { PortalAttempt } from "../identity/errors.js";

export type S5DirectoryLoadReason =
  | "blob-unavailable"
  | "blob-not-found"
  | "registry-unavailable"
  | "entry-unavailable";

/** One source's outcome when fetching a blob (`portal` is a host, or `"p2p"`). */
export type S5BlobAttempt = PortalAttempt;

export class S5DirectoryLoadError extends Error {
  /**
   * `true`  → transient/unavailable; retrying (with backoff) may succeed.
   * `false` → permanent/structural; retrying will not help, an explicit repair
   *           or human intervention is required.
   */
  readonly retryable: boolean;

  /**
   * Stable, bundle-independent discriminator. Prefer this over `instanceof`
   * in consumers, since `instanceof` is unreliable across duplicated module
   * instances / bundler boundaries.
   */
  readonly code = "S5_DIRECTORY_LOAD_ERROR";

  /**
   * Logical path of the directory that failed to load (e.g. `"home/fabstir/operators"`;
   * `""` for the filesystem root) — the DIRECTORY, not the path originally requested.
   *
   * This is what makes a path-scoped repair expressible: `fs.repairDirectory(err.path)`.
   * Best-effort: it is set wherever the failing call site knows the path (all directory
   * reads and writes on the identity's own tree). Sites that genuinely cannot know it —
   * HAMT-internal blobs, cross-identity public reads addressed only by public key —
   * leave it undefined rather than guess.
   */
  readonly path?: string;

  /**
   * Hex-encoded registry public key (33 bytes, multicodec-prefixed) of the failing
   * directory. Always set for directory-blob failures; useful for logs and for
   * correlating a failure with registry state. It is NOT sufficient to repair with —
   * writing needs the write key, which is derived from the path.
   */
  readonly publicKey?: string;

  /**
   * Why the directory cannot be loaded. All reasons are retryable except `'blob-not-found'`:
   * every configured portal answered its authoritative "not stored here" for the directory's
   * blob — a dangling entry, to be repaired or re-uploaded rather than retried (beta.57).
   * `repairDirectory` acts on `'blob-unavailable'` and `'blob-not-found'` only — rebuilding a
   * directory because its *registry* could not be reached would replace a healthy directory.
   */
  readonly reason?: S5DirectoryLoadReason;

  /** The blob's CID as asked of the portals (blob failures only). */
  readonly cid?: string;

  /** Every source tried for the blob and its outcome (blob failures only; plain data). */
  readonly attempts?: S5BlobAttempt[];

  /** When retrying could help, in ms (blob failures only). */
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    opts: {
      retryable: boolean;
      cause?: unknown;
      path?: string;
      publicKey?: string;
      reason?: S5DirectoryLoadReason;
      cid?: string;
      attempts?: S5BlobAttempt[];
      retryAfterMs?: number;
    }
  ) {
    super(message);
    this.name = "S5DirectoryLoadError";
    this.retryable = opts.retryable;
    if (opts.path !== undefined) this.path = opts.path;
    if (opts.publicKey !== undefined) this.publicKey = opts.publicKey;
    if (opts.reason !== undefined) this.reason = opts.reason;
    if (opts.cid !== undefined) this.cid = opts.cid;
    // Copied as plain data: `cause` is flattened to a string (structured-clone safety), so the
    // blob error's details would otherwise never reach fs.get/put/list callers.
    if (opts.attempts !== undefined) this.attempts = opts.attempts.map((a) => ({ ...a }));
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.cause !== undefined) {
      // Preserve a short description of the underlying cause WITHOUT holding a
      // reference to the original Error object: a nested Error in `cause` is a
      // structured-clone hazard across worker/IPC boundaries (it can crash the
      // host). A string is safe to serialise and enough for diagnostics.
      const c: any = opts.cause;
      (this as unknown as { cause?: unknown }).cause =
        c instanceof Error ? `${c.name}: ${c.message}` : String(c);
    }
    // Restore the prototype chain (TS downlevel / extends-Error caveat).
    Object.setPrototypeOf(this, S5DirectoryLoadError.prototype);
  }
}

/** Type guard for the directory-load error (bundle-safe). */
export function isS5DirectoryLoadError(e: unknown): e is S5DirectoryLoadError {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { code?: unknown }).code === "S5_DIRECTORY_LOAD_ERROR"
  );
}

/**
 * If `error` looks like a blob 404 / not-found, return a retryable
 * `S5DirectoryLoadError`; otherwise return it unchanged. Used to give HAMT
 * shard-root and internal-node blob downloads the SAME retryable contract as
 * `_fetchDirectoryMetadata`'s directory-blob 404 — so a transient 404 of a
 * *sharded* directory's blobs is never silently treated as empty by the
 * walker / batch / list consumers (which would drop large subtrees).
 */
export function as404DirLoadError(
  error: unknown,
  context = "directory blob",
  attribution?: { path?: string; publicKey?: string }
): unknown {
  if (isS5DirectoryLoadError(error)) return error; // already typed
  const typed = blobFailureToDirLoadError(error, context, attribution);
  if (typed) return typed;
  const msg = ((error as { message?: unknown })?.message?.toString() || "").toLowerCase();
  const status = (error as { status?: unknown })?.status;
  if (msg.includes("404") || msg.includes("not found") || status === 404) {
    return new S5DirectoryLoadError(
      `${context} is temporarily unavailable (404); likely a transient propagation ` +
        `failure — retry. Refusing to treat it as empty (that would drop data).`,
      { retryable: true, cause: error, reason: "blob-unavailable", ...attribution }
    );
  }
  return error;
}

/**
 * Outcome of `FS5.repairDirectory`.
 *
 * `repaired: false` always means **nothing was written**:
 * - `"loadable"`  — re-checked at repair time and the blob came back. This is the
 *   safety property of the reactive design: a 404 that was genuinely transient and
 *   has since resolved is a no-op, not a rebuild.
 * - `"absent"`    — no registry entry at this key; there is nothing to repair, and a
 *   normal write will create the directory through the usual guarded path.
 * - `"not-derivable"` — the parent links this name to a public key that does not match
 *   the one derived from the path (an externally-linked/mounted directory). Repair
 *   needs the derived write key, so it refuses rather than write to the wrong key.
 *
 * `repaired: true` republishes an EMPTY directory at `newRevision`. For a non-root
 * path this is LOSSY: the lost blob held the child names, so there is nothing to
 * enumerate. The subtree is not destroyed — child keys are derived from the parent
 * write key plus the name, so re-writing a known path re-links the surviving children.
 * For the root (`path: ""`) the repair is lossless: `home`/`archive` are conventional
 * and are re-linked in the same write (reported in `relinked`).
 */
export type RepairResult =
  | {
      repaired: false;
      reason: "loadable" | "absent" | "not-derivable";
      path: string;
      publicKey: string;
    }
  | {
      repaired: true;
      path: string;
      publicKey: string;
      previousRevision: number;
      newRevision: number;
      /** Names re-linked into the rebuilt directory (root repair only). */
      relinked?: string[];
    };

/**
 * Map a typed blob failure from the identity API (`S5BlobUnavailableError` /
 * `S5BlobNotFoundError`) to the directory-load contract; `undefined` for anything else.
 * Classification is by TYPE: those errors deliberately avoid the words "not found" (beta.57).
 */
export function blobFailureToDirLoadError(
  error: unknown,
  context = "directory blob",
  attribution?: { path?: string; publicKey?: string }
): S5DirectoryLoadError | undefined {
  const e = error as { cid?: string; attempts?: S5BlobAttempt[]; retryAfterMs?: number };
  if (isS5BlobNotFoundError(error)) {
    return new S5DirectoryLoadError(
      `${context} is not stored on any configured portal (authoritative answer); the entry is ` +
        `dangling — repair it or upload the content again. Retrying will not help.`,
      { retryable: false, reason: "blob-not-found", cause: error, cid: e.cid, attempts: e.attempts, ...attribution }
    );
  }
  if (isS5BlobUnavailableError(error)) {
    return new S5DirectoryLoadError(
      `${context} is temporarily unavailable (no source delivered it) — retry later. ` +
        `Refusing to treat it as empty (that would drop data).`,
      {
        retryable: true,
        reason: "blob-unavailable",
        cause: error,
        cid: e.cid,
        attempts: e.attempts,
        retryAfterMs: e.retryAfterMs,
        ...attribution,
      }
    );
  }
  return undefined;
}

/**
 * Must this load error reach the caller rather than be skipped? Retryable ones (the tree was
 * only partly read) and a dangling directory (`'blob-not-found'` — visible and fixable, never
 * silently dropped from a walk, copy or delete).
 */
export function surfacesLoadError(e: unknown): e is S5DirectoryLoadError {
  return isS5DirectoryLoadError(e) && (e.retryable || e.reason === "blob-not-found");
}

/**
 * Certain absence, typed (beta.57): `Directory "…" does not exist` (a parent that does not link
 * the child) and `Path not found: …` (`FS5Advanced.pathToCID`). Their messages are kept
 * byte-for-byte (callers parse them); this guard is the stable alternative — `code`
 * `'S5_PATH_NOT_FOUND'`. With `{ fresh: true }` reads it is certain for same-origin tabs.
 */
export function isS5PathNotFoundError(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "S5_PATH_NOT_FOUND";
}
