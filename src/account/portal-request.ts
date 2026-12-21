/**
 * One bounded, classified request to a portal's account API (login / register), beta.57.
 *
 * Both endpoints used a bare global `fetch`: no timeout (a portal that accepted the connection
 * and never answered hung `S5.create()` via `setupAccount` → login) and errors that printed a
 * stream object instead of the portal's text. This helper bounds headers and body separately,
 * honours and feeds the shared portal cool-down, and turns every failure into an
 * `S5PortalError` whose message keeps the familiar `HTTP <status>:` prefix but never quotes the
 * portal's text (that goes in `responseText`) — portal messages like "account not found" would
 * otherwise read as absence to callers that scan for that wording.
 */
import { S5PortalError, PortalOperation } from "../identity/errors.js";
import {
  PortalRetryOptions,
  classifyStatus,
  parseRetryAfter,
  portalCooldownRemaining,
  recordPortalBusy,
  recordPortalSuccess,
  recordPortalTransient,
} from "../identity/portal-policy.js";
import { abortable } from "../util/abortable.js";
import { linkAbort, throwIfAborted } from "../util/abort.js";
import { S5AbortError } from "../identity/errors.js";

export interface PortalAuthOptions {
  /** HTTP client (defaults to the global `fetch`). */
  fetch?: (url: string, init?: any) => Promise<any>;
  /** Budget until response headers (default 15000 ms). */
  headersTimeoutMs?: number;
  /** Budget for the response body (default 30000 ms). */
  bodyTimeoutMs?: number;
  /** Cool-down / back-off tuning shared with uploads and downloads. */
  portalRetry?: PortalRetryOptions;
  /** Caller cancellation: stops the in-flight request (`S5AbortError`; register ⇒ outcome unknown). */
  signal?: AbortSignal;
}

export interface PortalAuthResponse {
  status: number;
  headers: { get(name: string): string | null };
  text: string;
}

const MAX_RESPONSE_TEXT = 500;

export async function portalAuthRequest(
  url: string,
  init: Record<string, unknown>,
  host: string,
  operation: PortalOperation,
  opts?: PortalAuthOptions
): Promise<PortalAuthResponse> {
  const abortKind = operation === "register" ? "write" : "read";
  throwIfAborted(opts?.signal, abortKind);
  const cooling = portalCooldownRemaining(host, operation);
  if (cooling > 0) {
    throw new S5PortalError(`HTTP 503: portal ${operation} is cooling down; retry after ${Math.ceil(cooling / 1000)}s`, {
      reason: "busy",
      operation,
      portal: host,
      retryAfterMs: cooling,
      attempts: [{ portal: host, outcome: "busy", skipped: true }],
    });
  }

  const doFetch = opts?.fetch ?? ((u: string, i?: any) => globalThis.fetch(u, i));
  const headersTimeoutMs = opts?.headersTimeoutMs ?? 15000;
  const bodyTimeoutMs = opts?.bodyTimeoutMs ?? 30000;
  const controller = new AbortController();
  const unlink = linkAbort(opts?.signal, controller);
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => controller.abort(new Error(`portal ${operation} headers timeout after ${headersTimeoutMs}ms`)),
    headersTimeoutMs
  );

  const transient = (status?: number): Error => {
    if (opts?.signal?.aborted) {
      // The portal keeps working on an abandoned request: count it toward back-off (K14).
      recordPortalTransient(host, operation, opts?.portalRetry);
      return new S5AbortError(abortKind, opts.signal.reason);
    }
    const cooldown = recordPortalTransient(host, operation, opts?.portalRetry);
    const what = controller.signal.aborted
      ? "timed out"
      : status !== undefined
        ? "server error"
        : "failed at the network level";
    return new S5PortalError(
      status !== undefined ? `HTTP ${status}: portal ${operation} ${what}` : `Portal ${operation} ${what}`,
      {
        reason: cooldown !== undefined ? "busy" : "transient",
        operation,
        portal: host,
        status,
        retryAfterMs: cooldown,
        attempts: [{ portal: host, status, outcome: controller.signal.aborted ? "timeout" : "transient" }],
      }
    );
  };

  try {
    let res: any;
    try {
      res = await abortable(doFetch(url, { ...init, signal: controller.signal }), controller.signal);
    } catch {
      throw transient();
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new Error(`portal ${operation} body timeout after ${bodyTimeoutMs}ms`)),
      bodyTimeoutMs
    );
    let text = "";
    try {
      text = String(await abortable(res.text(), controller.signal));
    } catch {
      throw transient(res.status);
    }

    if (res.ok) {
      recordPortalSuccess(host, operation);
      return { status: res.status, headers: res.headers, text };
    }

    const status: number = res.status;
    const cls = classifyStatus(status);
    const responseText = text.slice(0, MAX_RESPONSE_TEXT);
    if (cls === "busy") {
      const retryAfterMs = recordPortalBusy(
        host,
        operation,
        status,
        parseRetryAfter(res.headers?.get?.("retry-after")),
        opts?.portalRetry
      );
      throw Object.assign(
        new S5PortalError(`HTTP ${status}: portal ${operation} busy; retry after ${Math.ceil(retryAfterMs / 1000)}s`, {
          reason: "busy",
          operation,
          portal: host,
          status,
          retryAfterMs,
          attempts: [{ portal: host, status, outcome: "busy" }],
        }),
        { responseText }
      );
    }
    if (cls === "transient") {
      throw Object.assign(transient(status), { responseText });
    }
    throw Object.assign(
      new S5PortalError(`HTTP ${status}: portal ${operation} rejected`, {
        reason: "rejected",
        operation,
        portal: host,
        status,
        attempts: [{ portal: host, status, outcome: "rejected" }],
      }),
      { responseText }
    );
  } finally {
    clearTimeout(timer);
    unlink();
  }
}
