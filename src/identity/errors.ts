/**
 * Typed portal and storage-service errors (beta.57).
 *
 * Wording rule shared by every error here: no message contains "not found", "does not exist",
 * "Path not found" or "same name". Downstream code (and FS5's own parent walk) reads those
 * phrases as certain absence or as a create race; these errors mean neither. Callers should
 * branch on `code` / the type guards, never on message text. No key material appears in any
 * message or field.
 */

/** What happened on one request (or one skipped request) to one source. */
export interface PortalAttempt {
  /** Portal host, or `"p2p"` for the peer-to-peer network. */
  portal: string;
  /** HTTP status, when a response arrived (absent for network errors, timeouts, aborts). */
  status?: number;
  outcome: "busy" | "transient" | "rejected" | "integrity" | "not-found" | "timeout" | "error";
  /** `true` when the portal was not contacted because it was cooling down. */
  skipped?: boolean;
  /** For an upload that got no HTTP answer: the code of the network error (e.g. `ECONNRESET`), or else its text. */
  cause?: string;
}

/** The code of a network error, or else its text, for `PortalAttempt.cause`. Never throws. */
export function networkErrorCause(e: unknown): string | undefined {
  // Node's fetch throws "fetch failed" and keeps the reason in `cause`.
  let text: string | undefined;
  for (let at = e, depth = 0; at !== null && typeof at === "object" && depth < 4; depth++) {
    const { code, message, cause } = at as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof code === "string" && code !== "") return code.slice(0, 200);
    if (typeof message === "string" && message !== "") text = message;
    at = cause;
  }
  return text?.slice(0, 200);
}

export type PortalOperation = "upload" | "download" | "login" | "register";
export type PortalErrorReason = "busy" | "transient" | "rejected" | "integrity";

/**
 * A portal request failed. `reason`:
 * - `busy`      — the portal said 429/503 (or kept failing at the network level); retry after
 *                 `retryAfterMs`, never immediately;
 * - `transient` — a network error, timeout or 5xx; retry with back-off;
 * - `rejected`  — the portal refused the request (4xx); retrying will not help;
 * - `integrity` — the portal answered with the wrong content.
 */
export class S5PortalError extends Error {
  readonly code = "S5_PORTAL_ERROR";
  readonly retryable: boolean;
  readonly reason: PortalErrorReason;
  readonly operation: PortalOperation;
  readonly portal?: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly attempts: PortalAttempt[];
  /** The portal's own response text (truncated), when it sent one — data, never in `message`. */
  readonly responseText?: string;

  constructor(
    message: string,
    opts: {
      reason: PortalErrorReason;
      operation: PortalOperation;
      portal?: string;
      status?: number;
      retryAfterMs?: number;
      attempts?: PortalAttempt[];
    }
  ) {
    super(message);
    this.name = "S5PortalError";
    this.reason = opts.reason;
    this.operation = opts.operation;
    this.retryable = opts.reason === "busy" || opts.reason === "transient";
    if (opts.portal !== undefined) this.portal = opts.portal;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    this.attempts = opts.attempts ?? [];
    Object.setPrototypeOf(this, S5PortalError.prototype);
  }
}

export function isS5PortalError(e: unknown): e is S5PortalError {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "S5_PORTAL_ERROR";
}

/**
 * A blob could not be fetched from any source right now (P2P timed out or failed; every
 * portal was busy, timed out, errored, or answered without the authoritative "not stored"
 * signal). Retryable — after `retryAfterMs` when given. `attempts` lists every source's
 * outcome; `cached` says the miss was remembered from a recent attempt (no request was sent).
 */
export class S5BlobUnavailableError extends Error {
  readonly code = "S5_BLOB_UNAVAILABLE";
  readonly retryable = true;
  readonly cid: string;
  readonly cached: boolean;
  readonly retryAfterMs?: number;
  readonly attempts: PortalAttempt[];

  constructor(message: string, opts: { cid: string; cached: boolean; retryAfterMs?: number; attempts: PortalAttempt[] }) {
    super(message);
    this.name = "S5BlobUnavailableError";
    this.cid = opts.cid;
    this.cached = opts.cached;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    this.attempts = opts.attempts;
    Object.setPrototypeOf(this, S5BlobUnavailableError.prototype);
  }
}

/**
 * Every configured portal that was asked answered with its authoritative "not stored here"
 * signal (`404` + `X-S5-Blob-Status: not-found`) and no source delivered the blob. Not
 * retryable as such — but the signal is per portal and not cached by it, so the blob appears
 * if it is uploaded later. P2P is never authoritative.
 */
export class S5BlobNotFoundError extends Error {
  readonly code = "S5_BLOB_NOT_FOUND";
  readonly retryable = false;
  readonly cid: string;
  readonly cached: boolean;
  readonly retryAfterMs?: number;
  readonly attempts: PortalAttempt[];

  constructor(message: string, opts: { cid: string; cached: boolean; retryAfterMs?: number; attempts: PortalAttempt[] }) {
    super(message);
    this.name = "S5BlobNotFoundError";
    this.cid = opts.cid;
    this.cached = opts.cached;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    this.attempts = opts.attempts;
    Object.setPrototypeOf(this, S5BlobNotFoundError.prototype);
  }
}

export function isS5BlobUnavailableError(e: unknown): e is S5BlobUnavailableError {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "S5_BLOB_UNAVAILABLE";
}

export function isS5BlobNotFoundError(e: unknown): e is S5BlobNotFoundError {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "S5_BLOB_NOT_FOUND";
}

/**
 * The portal-account record (the "storage services") could not be read, so account writes —
 * registering, storing credentials, saving the record, and uploads that need a portal account —
 * are refused rather than decided on a guess. Retryable; the instance keeps retrying the read in
 * the background (`reloadStorageServices()` joins it). Carries no key material.
 */
export class S5StorageServicesUnavailableError extends Error {
  readonly code = "S5_STORAGE_SERVICES_UNAVAILABLE";
  readonly retryable = true;
  readonly retryAfterMs?: number;

  constructor(message?: string, opts: { retryAfterMs?: number; cause?: unknown } = {}) {
    super(
      message ??
        "Portal account record is unavailable right now; account changes are paused until it can be " +
          "read again (retrying in the background)."
    );
    this.name = "S5StorageServicesUnavailableError";
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.cause !== undefined) {
      const c: any = opts.cause;
      (this as unknown as { cause?: unknown }).cause =
        c instanceof Error ? `${c.name}: ${c.message}` : String(c);
    }
    Object.setPrototypeOf(this, S5StorageServicesUnavailableError.prototype);
  }
}

export function isS5StorageServicesUnavailableError(e: unknown): e is S5StorageServicesUnavailableError {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "S5_STORAGE_SERVICES_UNAVAILABLE";
}

/**
 * Internal (not exported from the package): a hidden-DB record exists but cannot be read now,
 * or no peer could be asked. `notFound` — every portal answered its authoritative "not stored".
 * `S5APIWithIdentity` turns it into `S5StorageServicesUnavailableError` for callers.
 */
export class S5HiddenDataUnavailableError extends Error {
  readonly code = "S5_HIDDEN_DATA_UNAVAILABLE";
  readonly retryable = true;
  readonly revision?: number;
  readonly notFound: boolean;
  readonly retryAfterMs?: number;

  constructor(opts: { revision?: number; cause?: unknown; notFound?: boolean; retryAfterMs?: number }) {
    super("Hidden record unavailable right now");
    this.name = "S5HiddenDataUnavailableError";
    if (opts.revision !== undefined) this.revision = opts.revision;
    this.notFound = opts.notFound ?? false;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.cause !== undefined) {
      const c: any = opts.cause;
      (this as unknown as { cause?: unknown }).cause = c instanceof Error ? `${c.name}: ${c.message}` : String(c);
    }
    Object.setPrototypeOf(this, S5HiddenDataUnavailableError.prototype);
  }
}

export function isS5HiddenDataUnavailableError(e: unknown): e is S5HiddenDataUnavailableError {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "S5_HIDDEN_DATA_UNAVAILABLE";
}

/**
 * The caller aborted (its `AbortSignal` fired). `name` is `'AbortError'` and `cause` is the
 * signal's own reason, so "I cancelled this" is easy to tell from "the portal failed". Reads are
 * `retryable: true` (an abandoned read is "unavailable", never "not found"); writes carry
 * `outcome: 'unknown'` — the request may have reached the portal, so it is never "nothing
 * happened".
 */
export class S5AbortError extends Error {
  readonly code = "S5_ABORTED";
  readonly retryable: boolean;
  readonly outcome?: "unknown";

  constructor(kind: "read" | "write", reason: unknown) {
    super(kind === "read" ? "Aborted by the caller (read)" : "Aborted by the caller (write; outcome unknown)");
    this.name = "AbortError";
    this.retryable = kind === "read";
    if (kind === "write") this.outcome = "unknown";
    (this as unknown as { cause?: unknown }).cause = reason;
    Object.setPrototypeOf(this, S5AbortError.prototype);
  }
}

export function isS5AbortError(e: unknown): e is S5AbortError {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "S5_ABORTED";
}
