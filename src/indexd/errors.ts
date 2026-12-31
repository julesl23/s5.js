/**
 * Typed errors of the indexd backend (D9). Rules shared by all of them: a stable `code`, a `retryable`
 * flag, an `is…` guard that works across bundles, and no message that could be read as certain
 * absence ("not" + "found" and the like). What the indexer or the SDK said is in `indexerText`.
 */
import { FAILURE_STATUS, FAILURE_TEXTS, type FailureKind } from "./assumed.js";

abstract class S5IndexdError extends Error {
  abstract readonly code: string;
  abstract readonly retryable: boolean;
  /** What the indexer or the Sia SDK said. For logs; never for decisions. */
  readonly indexerText?: string;
  constructor(name: string, message: string, indexerText?: string) {
    super(message);
    this.name = name;
    if (indexerText !== undefined) this.indexerText = indexerText;
  }
}
const guard = <T>(code: string) => (e: unknown): e is T =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === code;

const mb = (n: number) => `${Math.ceil(n / 1_000_000)} MB`;

/** How much space comes back, and when at the earliest (D5.6). */
export interface FreeingSpace {
  bytes: number;
  /** Milliseconds since 1970. */
  from: number;
}

/** The account has no room for an upload. Never thrown by `put`: the change is safe on this device. */
export class S5IndexdStorageFullError extends S5IndexdError {
  readonly code = "S5_INDEXD_STORAGE_FULL";
  readonly retryable = false;
  /** Is it the limit of this app, or of the user's whole plan? */
  readonly scope: "app" | "account";
  readonly maxBytes?: number;
  readonly usedBytes?: number;
  readonly reserveBytes?: number;
  readonly freeing: FreeingSpace[];
  constructor(opts: { scope: "app" | "account"; maxBytes?: number; usedBytes?: number; reserveBytes?: number; freeing?: FreeingSpace[]; indexerText?: string }) {
    super(
      "S5IndexdStorageFullError",
      `${opts.scope === "app" ? "The storage limit of this app" : "The storage of the user's Sia account"} is used up. ` +
        "Nothing was uploaded. Changes are kept on this device and go up when there is room.",
      opts.indexerText
    );
    this.scope = opts.scope;
    if (opts.maxBytes !== undefined) this.maxBytes = opts.maxBytes;
    if (opts.usedBytes !== undefined) this.usedBytes = opts.usedBytes;
    if (opts.reserveBytes !== undefined) this.reserveBytes = opts.reserveBytes;
    this.freeing = opts.freeing ?? [];
  }
}
export const isS5IndexdStorageFullError = guard<S5IndexdStorageFullError>("S5_INDEXD_STORAGE_FULL");

/** The user's plan allows no further app. */
export class S5IndexdAppLimitError extends S5IndexdError {
  readonly code = "S5_INDEXD_APP_LIMIT";
  readonly retryable = false;
  constructor(indexerText?: string) {
    super("S5IndexdAppLimitError", "The user's Sia storage plan allows no further app. An app has to be removed there, or the plan changed.", indexerText);
  }
}
export const isS5IndexdAppLimitError = guard<S5IndexdAppLimitError>("S5_INDEXD_APP_LIMIT");

export type S5IndexdApprovalReason =
  | "rejected" | "expired" | "aborted" | "key-mismatch"
  /** The user has removed this app from the Sia account. Its data there is being deleted for good. */
  | "withdrawn"
  /** The indexer refuses this app, and it does not say why. */
  | "refused"
  /** Approved again while the old data is still being deleted: try again in about a quarter of an hour. */
  | "removal-in-progress";
const APPROVAL_TEXT: Record<S5IndexdApprovalReason, string> = {
  rejected: "The user refused the app, or the request had expired.",
  expired: "The approval request expired before the user answered. Ask for a new one.",
  aborted: "Waiting for the approval was cancelled.",
  "key-mismatch": "The Sia SDK does not accept the recovery phrase derived from the S5 seed.",
  withdrawn: "This app no longer has access to the user's Sia storage. The files it kept there are being deleted; the files on this device are untouched.",
  refused: "The user's Sia storage refuses this app. The indexer does not say why.",
  "removal-in-progress": "The user's Sia storage is still deleting the data of the earlier approval. Ask for approval again in about a quarter of an hour.",
};
export class S5IndexdApprovalError extends S5IndexdError {
  readonly code = "S5_INDEXD_APPROVAL";
  readonly retryable = false;
  readonly reason: S5IndexdApprovalReason;
  constructor(reason: S5IndexdApprovalReason, indexerText?: string) {
    super("S5IndexdApprovalError", APPROVAL_TEXT[reason], indexerText);
    this.reason = reason;
  }
}
export const isS5IndexdApprovalError = guard<S5IndexdApprovalError>("S5_INDEXD_APPROVAL");

/** The indexer, or a storage provider behind it, cannot be reached or did not answer properly. */
export class S5IndexerUnavailableError extends S5IndexdError {
  readonly code = "S5_INDEXER_UNAVAILABLE";
  readonly retryable = true;
  readonly retryAfterMs?: number;
  constructor(message?: string, opts: { indexerText?: string; retryAfterMs?: number } = {}) {
    super("S5IndexerUnavailableError", message ?? "The Sia indexer cannot be reached right now. Try again later.", opts.indexerText);
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
  }
}
export const isS5IndexerUnavailableError = guard<S5IndexerUnavailableError>("S5_INDEXER_UNAVAILABLE");

export type S5IndexdEnvironmentReason =
  | "sdk-missing" | "sdk-version" | "webtransport-unavailable" | "private-relay" | "platform" | "clock"
  | "no-local-storage" | "local-storage-in-use";
const ENVIRONMENT_TEXT: Record<S5IndexdEnvironmentReason, string> = {
  "sdk-missing": "The Sia SDK is not installed. Run: npm install @siafoundation/sia-storage@0.2.0",
  "sdk-version": "The installed Sia SDK is not the version this release was made for. Run: npm install @siafoundation/sia-storage@0.2.0",
  "webtransport-unavailable": "This browser has no WebTransport, which Sia storage needs (Chrome 97, Firefox 114, Safari 26.4 or newer, and https).",
  "private-relay": "Sia storage does not work through iCloud Private Relay. It has to be turned off for this site.",
  platform: "The Sia SDK has no version for this system. In Node it needs macOS, Windows or Linux with glibc 2.38 or newer (Ubuntu 24.04, Debian 13; not Alpine), 64 bit.",
  clock: "This device's clock is wrong, so the indexer refuses its requests. Nothing has been deleted.",
  "no-local-storage": "Saves are kept on this device first, and there is no place for them. In Node, pass `storage: directoryStore(path)`.",
  "local-storage-in-use": "Another process is using this storage folder. Each process needs a folder of its own.",
};
export class S5IndexdEnvironmentError extends S5IndexdError {
  readonly code = "S5_INDEXD_ENVIRONMENT";
  readonly retryable = false;
  readonly reason: S5IndexdEnvironmentReason;
  constructor(reason: S5IndexdEnvironmentReason, indexerText?: string) {
    super("S5IndexdEnvironmentError", ENVIRONMENT_TEXT[reason], indexerText);
    this.reason = reason;
  }
}
export const isS5IndexdEnvironmentError = guard<S5IndexdEnvironmentError>("S5_INDEXD_ENVIRONMENT");

/** A part of the S5.js API that the indexd backend does not have (yet). Nothing was read or stored. */
export class S5IndexdUnsupportedError extends S5IndexdError {
  readonly code = "S5_INDEXD_UNSUPPORTED";
  readonly retryable = false;
  readonly method: string;
  constructor(method: string) {
    super("S5IndexdUnsupportedError", `"${method}" is not supported with an indexd account. Nothing was read or stored.`);
    this.method = method;
  }
}
export const isS5IndexdUnsupportedError = guard<S5IndexdUnsupportedError>("S5_INDEXD_UNSUPPORTED");

/** Other devices stored the same folder first, three times in a row. The changes wait on this device. */
export class S5IndexdWriteConflictError extends S5IndexdError {
  readonly code = "S5_INDEXD_WRITE_CONFLICT";
  readonly retryable = true;
  constructor() {
    super("S5IndexdWriteConflictError", "Other devices stored the same folder first, three times in a row. The changes are kept on this device and are tried again.");
  }
}
export const isS5IndexdWriteConflictError = guard<S5IndexdWriteConflictError>("S5_INDEXD_WRITE_CONFLICT");

/** This device could not store a change. Nothing was saved, and nothing saved earlier was touched. */
export class S5IndexdLocalStorageError extends S5IndexdError {
  readonly code = "S5_INDEXD_LOCAL_STORAGE";
  readonly retryable = false;
  readonly reason: "full" | "unavailable" | "damaged";
  constructor(reason: "full" | "unavailable" | "damaged", detail?: string) {
    super(
      "S5IndexdLocalStorageError",
      (reason === "full"
        ? "This device's storage is full, so nothing was saved."
        : reason === "unavailable"
          ? "This device's storage cannot be used, so nothing was saved."
          : "A part of what this device keeps is missing or unreadable.") + " Nothing saved earlier was changed.",
      detail
    );
    this.reason = reason;
  }
}
export const isS5IndexdLocalStorageError = guard<S5IndexdLocalStorageError>("S5_INDEXD_LOCAL_STORAGE");

/** More would wait for upload on this device than allowed. Nothing was saved. */
export class S5IndexdWaitingLimitError extends S5IndexdError {
  readonly code = "S5_INDEXD_WAITING_LIMIT";
  readonly retryable = true;
  readonly waitingBytes: number;
  readonly limitBytes: number;
  readonly neededBytes: number;
  /** Why uploading has stopped, if it has. */
  readonly blocked?: string;
  constructor(opts: { waitingBytes: number; limitBytes: number; neededBytes: number; blocked?: string }) {
    super(
      "S5IndexdWaitingLimitError",
      `Nothing was saved: ${mb(opts.waitingBytes)} are waiting to be uploaded from this device, ${mb(opts.neededBytes)} more are too many ` +
        `(limit ${mb(opts.limitBytes)}). ` +
        (opts.neededBytes > opts.limitBytes ? "This file is larger than the limit, so waiting does not help." : "Try again after an upload.")
    );
    this.waitingBytes = opts.waitingBytes;
    this.limitBytes = opts.limitBytes;
    this.neededBytes = opts.neededBytes;
    if (opts.blocked !== undefined) this.blocked = opts.blocked;
  }
}
export const isS5IndexdWaitingLimitError = guard<S5IndexdWaitingLimitError>("S5_INDEXD_WAITING_LIMIT");

/** The account was emptied (or is another one), and the app has not said what to do. */
export class S5IndexdAccountEmptiedError extends S5IndexdError {
  readonly code = "S5_INDEXD_ACCOUNT_EMPTIED";
  readonly retryable = false;
  constructor() {
    super("S5IndexdAccountEmptiedError", "The user's Sia storage no longer has the files of this app. Nothing is uploaded until the app calls resolveEmptiedAccount('upload') or ('discard').");
  }
}
export const isS5IndexdAccountEmptiedError = guard<S5IndexdAccountEmptiedError>("S5_INDEXD_ACCOUNT_EMPTIED");

export type S5IndexdUpdateReason = "newer-release" | "newer-store" | "newer-tab";
/** A newer release of the app is in use, in the account or on this device. */
export class S5IndexdUpdateRequiredError extends S5IndexdError {
  readonly code = "S5_INDEXD_UPDATE_REQUIRED";
  readonly retryable = false;
  readonly reason: S5IndexdUpdateReason;
  /** `false`: this call saved nothing. Keep the content until the page has been reloaded. */
  readonly saved?: false;
  constructor(reason: S5IndexdUpdateReason) {
    super(
      "S5IndexdUpdateRequiredError",
      reason === "newer-tab"
        ? "A newer version of this app is open in another tab, so this tab has stopped. This call saved nothing: keep the content, ask the user to reload the page, then save it again."
        : reason === "newer-store"
          ? "What this device keeps was written by a newer version of this app. Update the app. Nothing was changed."
          : "The account holds data written by a newer version of this app. Changes are kept on this device; update the app to upload them."
    );
    this.reason = reason;
    if (reason === "newer-tab") this.saved = false;
  }
}
export const isS5IndexdUpdateRequiredError = guard<S5IndexdUpdateRequiredError>("S5_INDEXD_UPDATE_REQUIRED");

/** `signOut()` would remove changes that were never uploaded. Nothing was removed. */
export class S5IndexdWaitingChangesError extends S5IndexdError {
  readonly code = "S5_INDEXD_WAITING_CHANGES";
  readonly retryable = false;
  readonly changes: number;
  readonly bytes: number;
  constructor(changes: number, bytes: number) {
    super("S5IndexdWaitingChangesError", `${changes} change(s) (${mb(bytes)}) exist only on this device. Call flush() first, or signOut({ discardWaiting: true }) after asking the user. Nothing was removed.`);
    this.changes = changes;
    this.bytes = bytes;
  }
}
export const isS5IndexdWaitingChangesError = guard<S5IndexdWaitingChangesError>("S5_INDEXD_WAITING_CHANGES");

/** Internal: a call has been made on an instance that was closed or signed out. */
export class S5IndexdClosedError extends S5IndexdError {
  readonly code = "S5_INDEXD_CLOSED";
  readonly retryable = false;
  constructor() {
    super("S5IndexdClosedError", "This connection was closed. Nothing was saved. Call S5Indexd.connect() again.");
  }
}
export const isS5IndexdClosedError = guard<S5IndexdClosedError>("S5_INDEXD_CLOSED");

/** Internal: what a request to the indexer failed with, recognised. */
export class PortError extends Error {
  readonly kind: FailureKind;
  readonly text: string;
  constructor(kind: FailureKind, text: string) {
    super(`Sia request failed (${kind})`);
    this.name = "PortError";
    this.kind = kind;
    // It comes from the indexer and ends up in logs and on screens (SR6).
    // The SDK puts the signed address of a request into it: only the part before the "?" may stay.
    this.text = text.slice(0, 2000).replace(/(\bhttps?:\/\/[^\s"'()<>?#]*)[?#][^\s"'()<>]*/gi, "$1").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 500);
  }
}
export const isPortError = (e: unknown, ...kinds: FailureKind[]): e is PortError =>
  e instanceof PortError && (kinds.length === 0 || kinds.includes(e.kind));

/** Recognise a failure of the SDK by its text (Q6). */
export function classifyFailure(e: unknown): PortError {
  if (e instanceof PortError) return e;
  const text = (e instanceof Error ? e.message : String(e)).slice(0, 10_000);
  for (const [pattern, kind] of FAILURE_TEXTS) if (pattern.test(text)) return new PortError(kind, text);
  const status = /(?:responded with an error: |Api\()(\d{3})/.exec(text)?.[1];
  return new PortError((status && FAILURE_STATUS[Number(status)]) || "unavailable", text);
}

/** The public error for a failure that ends a call or stops uploading. */
export function publicError(e: unknown): Error {
  if (!(e instanceof PortError)) return e instanceof Error ? e : new Error(String(e));
  switch (e.kind) {
    case "app-full": return new S5IndexdStorageFullError({ scope: "app", indexerText: e.text });
    case "account-full": return new S5IndexdStorageFullError({ scope: "account", indexerText: e.text });
    case "app-limit": return new S5IndexdAppLimitError(e.text);
    case "withdrawn": return new S5IndexdApprovalError("withdrawn", e.text);
    case "refused": return new S5IndexdApprovalError("refused", e.text);
    case "rejected": return new S5IndexdApprovalError("rejected", e.text);
    case "expired": return new S5IndexdApprovalError("expired", e.text);
    case "clock": return new S5IndexdEnvironmentError("clock", e.text);
    default: return new S5IndexerUnavailableError(undefined, { indexerText: e.text });
  }
}
