/**
 * Time, locks and signals of the surroundings, in one object, so that tests can replace them all:
 * hours of use then run in milliseconds, and two "tabs" can share a lock.
 */
import { S5AbortError } from "../identity/errors.js";
import type { AbortKind } from "../util/abort.js";
import { PortError } from "./errors.js";
import { systemLocks, type Locks } from "./locks.js";

/** Messages between the tabs of one device. A tab does not get its own. */
export interface Channel {
  post(message: unknown): void;
  close(): void;
}

export interface Env {
  /** Milliseconds since 1970 by this device's clock. May jump. */
  now(): number;
  /** Milliseconds that only grow; stands still while some devices sleep. */
  monotonic(): number;
  /** Call `work` once after `ms`; the result cancels it. Keeps a Node process alive only with `hold`: somebody is waiting for it. */
  timer(work: () => void, ms: number, hold?: boolean): () => void;
  readonly locks: Locks;
  channel(name: string, receive: (message: unknown) => void): Channel;
  /** `false` only if the system is sure. */
  online(): boolean;
  metered(): boolean;
  /** The user leaves the app (`hidden`), or the connection is back (`online`). Returns the way to stop listening. */
  listen(what: "hidden" | "online", work: () => void): () => void;
  /** The user closes the page: `ask` says whether the browser should ask first. Returns the way to stop. Missing where there is no page. */
  guardClosing?(ask: () => boolean): () => void;
  random(bytes: number): Uint8Array;
}

export function systemEnv(): Env {
  const g = globalThis as any;
  const connection = () => g.navigator?.connection;
  return {
    now: () => Date.now(),
    monotonic: () => performance.now(),
    timer(work, ms, hold) {
      const t: any = setTimeout(work, Math.min(ms, 2 ** 31 - 1));
      if (!hold) t?.unref?.();
      return () => clearTimeout(t);
    },
    locks: systemLocks(),
    channel(name, receive) {
      if (typeof g.BroadcastChannel !== "function") return { post() {}, close() {} };
      const c = new g.BroadcastChannel(name);
      c.onmessage = (e: { data: unknown }) => receive(e.data);
      c.unref?.();
      return { post: (m) => c.postMessage(m), close: () => c.close() };
    },
    online: () => g.navigator?.onLine !== false,
    metered: () => connection()?.saveData === true || connection()?.type === "cellular",
    listen(what, work) {
      const target = what === "hidden" ? g.document : g.window ?? g;
      if (typeof target?.addEventListener !== "function") return () => {};
      const type = what === "hidden" ? "visibilitychange" : "online";
      const on = () => { if (what === "online" || g.document.visibilityState === "hidden") work(); };
      target.addEventListener(type, on);
      return () => target.removeEventListener(type, on);
    },
    guardClosing(ask) {
      if (typeof g.window?.addEventListener !== "function") return () => {};
      const on = (e: any) => { if (ask()) { e.preventDefault(); e.returnValue = true; } };
      g.window.addEventListener("beforeunload", on);
      return () => g.window.removeEventListener("beforeunload", on);
    },
    random: (n) => g.crypto.getRandomValues(new Uint8Array(n)),
  };
}

/** Wait; an abort ends it early with `S5AbortError`. */
export function sleep(env: Env, ms: number, signal?: AbortSignal, kind: AbortKind = "read"): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new S5AbortError(kind, signal.reason));
    const stop = env.timer(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms, true);
    const onAbort = () => { stop(); reject(new S5AbortError(kind, signal!.reason)); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * One request, bounded: it is told to stop after `ms` or when the caller aborts, and OUR call ends then
 * even if the request ignores that (beta.55: a request that never answers must not stop anything else).
 */
export function bounded<T>(env: Env, ms: number, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, kind: AbortKind = "read"): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(new S5AbortError(kind, signal.reason));
    const controller = new AbortController();
    const end = (settle: () => void) => { stop(); signal?.removeEventListener("abort", onAbort); settle(); };
    const onAbort = () => end(() => { controller.abort(signal!.reason); reject(new S5AbortError(kind, signal!.reason)); });
    const stop = env.timer(() => end(() => {
      const e = new PortError("unavailable", `no answer within ${ms} ms`);
      controller.abort(e);
      reject(e);
    }), ms, true);
    signal?.addEventListener("abort", onAbort, { once: true });
    work(controller.signal).then((v) => end(() => resolve(v)), (e) => end(() => reject(e)));
  });
}

/** Do `work` for every item, `atOnce` at a time. The first failure ends it, after the running ones have settled. */
export async function inParallel<T>(items: readonly T[], atOnce: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { e: unknown } | undefined;
  await Promise.all(
    Array.from({ length: Math.min(atOnce, items.length) }, async () => {
      while (next < items.length && !failure) {
        const i = next++;
        try { await work(items[i], i); } catch (e) { failure ??= { e }; }
      }
    })
  );
  if (failure) throw failure.e;
}
