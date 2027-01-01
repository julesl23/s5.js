/**
 * Portal retry and cool-down policy (beta.57).
 *
 * Why this exists: on 2026-10-02 an overloaded portal got every failed upload re-sent three
 * times back to back, by every client, on 503 as on anything else. The rules here:
 *
 *  - In-call retries wait a jittered, exponentially growing delay with a FLOOR (equal jitter:
 *    half the step plus a random half), so a retry is never back to back. In-call waits never
 *    exceed `maxDelayMs`: callers (FS5) may hold a directory lock around an upload, so a longer
 *    `Retry-After` is reported (`retryAfterMs`) instead of waited out.
 *  - A busy portal (429/503, or a second consecutive transient failure — in a browser an
 *    overloaded portal's 503 usually arrives as a CORS-masked network error) enters a
 *    COOL-DOWN: no request at all until it ends. `Retry-After` when the portal sends it,
 *    otherwise an adaptive cool-down that doubles on each consecutive busy outcome and is reset
 *    by a success.
 *  - Cool-downs are scoped by (host, operation) — a slow missing-blob lookup on the download path
 *    must not block uploads — except 429, which is host-wide.
 *  - Uploads that fail at the same time count as one failure (beta.64), see `recordPortalUploadFailure`.
 *  - Requests that run at the same time (beta.59): a success does not end a cool-down that began after its
 *    request was sent; requests cancelled together count as one failure, and requests refused together as one
 *    busy outcome (not 2, 4, 8 s for one moment of trouble).
 *  - The state is module-level, keyed by host: every API instance in this JS realm shares it
 *    (it survives an identity switch). It is not shared across browser tabs.
 */
import type { PortalOperation } from "./errors.js";

export interface PortalRetryOptions {
  /** Attempts per portal per call (default 2: one retry after a transient failure). */
  maxAttemptsPerPortal?: number;
  /** First back-off step (default 1000 ms). */
  baseDelayMs?: number;
  /** Longest in-call wait (default 15000 ms). */
  maxDelayMs?: number;
  /** First adaptive cool-down (default 2000 ms). */
  minCooldownMs?: number;
  /** Longest adaptive cool-down (default 60000 ms). */
  maxCooldownMs?: number;
  /** Longest `Retry-After` honoured as a cool-down (default 600000 ms). */
  maxRetryAfterMs?: number;
  /** Random source in [0, 1) for jitter (default `Math.random`; injectable for tests). */
  random?: () => number;
}

export type ResolvedPortalRetry = Required<PortalRetryOptions>;

export function resolvePortalRetry(o?: PortalRetryOptions): ResolvedPortalRetry {
  return {
    maxAttemptsPerPortal: o?.maxAttemptsPerPortal ?? 2,
    baseDelayMs: o?.baseDelayMs ?? 1000,
    maxDelayMs: o?.maxDelayMs ?? 15000,
    minCooldownMs: o?.minCooldownMs ?? 2000,
    maxCooldownMs: o?.maxCooldownMs ?? 60000,
    maxRetryAfterMs: o?.maxRetryAfterMs ?? 600000,
    random: o?.random ?? Math.random,
  };
}

/** Equal-jitter back-off for the n-th retry (n ≥ 1): never 0, never above `maxDelayMs`. */
export function backoffDelay(n: number, policy: ResolvedPortalRetry): number {
  const step = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, n - 1));
  return step / 2 + policy.random() * (step / 2);
}

/** `Retry-After` as milliseconds: delta-seconds or an HTTP-date; anything else ⇒ undefined. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (value == null) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

interface CooldownState {
  until: number;
  /** Consecutive busy outcomes (drives the adaptive cool-down). */
  level: number;
  /** Consecutive transient failures, across calls (a second one counts as busy). */
  transientStreak: number;
  /** When (see `events`) the last cool-down was recorded, `level` rose, a cancelled request was last counted. */
  busyAt: number;
  raisedAt: number;
  abortCountedAt: number;
  /** The same for an upload that failed. */
  failureCountedAt: number;
}

/**
 * Counts requests sent and outcomes recorded, to tell which came first. Not the clock: two things in
 * one millisecond have an order too.
 */
let events = 0;

/** Call just before a request is sent; hand the result to the `record…` functions. */
export function portalRequestBegins(): number {
  return ++events;
}

const states = new Map<string, CooldownState>();
const HOST_WIDE = "*";

function keyOf(host: string, op: PortalOperation | typeof HOST_WIDE): string {
  return `${host}\u0000${op}`;
}

function stateOf(key: string): CooldownState {
  let s = states.get(key);
  if (!s) {
    s = { until: 0, level: 0, transientStreak: 0, busyAt: 0, raisedAt: 0, abortCountedAt: 0, failureCountedAt: 0 };
    states.set(key, s);
  }
  return s;
}

/** Remaining cool-down for `host` and `op` in ms (0 = may send). */
export function portalCooldownRemaining(host: string, op: PortalOperation, now = Date.now()): number {
  const own = states.get(keyOf(host, op))?.until ?? 0;
  const wide = states.get(keyOf(host, HOST_WIDE))?.until ?? 0;
  return Math.max(0, Math.max(own, wide) - now);
}

/**
 * Record a busy outcome and start the cool-down. Returns its length in ms: `Retry-After` when
 * given (capped), otherwise the adaptive length for this streak. With `began`, a request that was
 * already running when the streak last grew does not make it grow again: the same incident.
 */
export function recordPortalBusy(
  host: string,
  op: PortalOperation,
  status: number | undefined,
  retryAfterMs: number | undefined,
  options?: PortalRetryOptions,
  began?: number
): number {
  const policy = resolvePortalRetry(options);
  const s = stateOf(keyOf(host, status === 429 ? HOST_WIDE : op));
  s.transientStreak = 0;
  s.busyAt = ++events;
  if (began === undefined || s.raisedAt < began) {
    s.level += 1;
    s.raisedAt = s.busyAt;
  }
  const adaptive = Math.min(policy.maxCooldownMs, policy.minCooldownMs * 2 ** (s.level - 1));
  const ms = retryAfterMs !== undefined ? Math.min(retryAfterMs, policy.maxRetryAfterMs) : adaptive;
  s.until = Math.max(s.until, Date.now() + ms);
  return ms;
}

/**
 * Record a transient failure (network error, timeout, abort, 5xx). Returns the cool-down length
 * when this was the second in a row (the portal is then treated as busy), else `undefined`.
 */
export function recordPortalTransient(
  host: string,
  op: PortalOperation,
  options?: PortalRetryOptions,
  began?: number
): number | undefined {
  const s = stateOf(keyOf(host, op));
  s.transientStreak += 1;
  if (s.transientStreak >= 2) return recordPortalBusy(host, op, undefined, undefined, options, began);
  return undefined;
}

/**
 * Record an upload that failed without a proper answer. Uploads that run at the same time and fail together
 * are one failure (beta.64): a connection that drops takes all of them with it, and each is to be tried again.
 * A failure counts only if its request was sent after the last one that counted. While a cool-down runs, its
 * remaining time is returned in any case: nothing may be sent again then.
 */
export function recordPortalUploadFailure(host: string, began: number, options?: PortalRetryOptions): number | undefined {
  const s = stateOf(keyOf(host, "upload"));
  if (s.failureCountedAt <= began) {
    s.failureCountedAt = ++events;
    recordPortalTransient(host, "upload", options, began);
  }
  return portalCooldownRemaining(host, "upload") || undefined;
}

/**
 * Record a request the caller cancelled. The portal goes on working on it, so it counts as a transient
 * failure; but all requests that were running when one was cancelled count together as ONE: stopping an
 * upload of several pieces must not refuse the next save.
 */
export function recordPortalAbort(
  host: string,
  op: PortalOperation,
  began: number,
  options?: PortalRetryOptions
): void {
  const s = stateOf(keyOf(host, op));
  if (s.abortCountedAt > began) return;
  s.abortCountedAt = ++events;
  recordPortalTransient(host, op, options, began);
}

/**
 * A success clears this operation's cool-down state (and a host-wide one). Not a cool-down that began
 * after this request was sent (`began`): the portal's newer word counts, above all its `Retry-After`.
 */
export function recordPortalSuccess(host: string, op: PortalOperation, began?: number): void {
  for (const key of [keyOf(host, op), keyOf(host, HOST_WIDE)]) {
    const s = states.get(key);
    if (s && began !== undefined && s.busyAt > began && s.until > Date.now()) continue;
    states.delete(key);
  }
}

/** Test-only: forget all cool-down state. */
export function resetPortalPolicyState(): void {
  states.clear();
}

/** Classify an HTTP status from a portal. */
export function classifyStatus(status: number): "busy" | "transient" | "rejected" {
  if (status === 429 || status === 503) return "busy";
  if (status === 408 || status >= 500) return "transient";
  return "rejected";
}
