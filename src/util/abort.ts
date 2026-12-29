/**
 * Caller cancellation helpers (beta.57).
 *
 * Rules (owner conditions K13–K17): one signal per call, never shared state; a caller's abort
 * stops that caller's request or wait and nothing else; the rejection is an `S5AbortError`
 * whose `cause` is the signal's own reason; listeners are always removed on settle (a
 * long-lived, app-wide signal must not accumulate them).
 */
import { S5AbortError } from "../identity/errors.js";
import { abortable } from "./abortable.js";

export type AbortKind = "read" | "write";

export function throwIfAborted(signal: AbortSignal | undefined, kind: AbortKind): void {
  if (signal?.aborted) throw new S5AbortError(kind, signal.reason);
}

/**
 * Forward the caller's `signal` into an owned per-request `controller`. Returns the unlink
 * function — call it in `finally`, every time.
 */
export function linkAbort(signal: AbortSignal | undefined, controller: AbortController): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    controller.abort(signal.reason);
    return () => {};
  }
  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/**
 * Wait for `promise`, but stop THIS caller's wait when `signal` fires. The awaited work itself
 * is not cancelled — it may be shared with other callers (e.g. one account-record read).
 */
export async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined, kind: AbortKind): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal, kind);
  try {
    return await abortable(promise, signal);
  } catch (e) {
    if (signal.aborted) throw new S5AbortError(kind, signal.reason);
    throw e;
  }
}

/** A delay that ends early (rejecting with `S5AbortError`) when `signal` fires. */
export function abortableSleep(ms: number, signal: AbortSignal | undefined, kind: AbortKind): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sleep = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  // Without the clean-up a cancelled wait of minutes would keep a Node process alive.
  return signal ? awaitWithSignal(sleep, signal, kind).finally(() => clearTimeout(timer)) : sleep;
}
