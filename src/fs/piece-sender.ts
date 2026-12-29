/**
 * Sending many pieces to a portal (beta.59): a few at a time, for hours if need be, over a line that
 * comes and goes.
 *
 * One loop starts every request, so there is one view of how the portal is doing: a pause holds for
 * all, after it one piece goes first, and requests that fail together are one incident. The errors
 * decide what happens: `retryable` ones are waited out, everything else ends the upload.
 */
import { isS5AbortError, isS5PortalError, S5AbortError } from "../identity/errors.js";
import { abortableSleep, linkAbort, throwIfAborted } from "../util/abort.js";

export interface PatienceOptions {
  /** Longest time one attempt may take; more than this is never counted for one. */
  timeoutMs: number;
  /** Trouble in a row, attempts and pauses together, after which the last error is thrown. */
  giveUpAfterMs: number;
  /** First pause (default 1000 ms); it doubles up to `maxDelayMs` (default 30000 ms). */
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
}

/**
 * How long to wait after trouble, and when to stop trying. Counts the time of attempts and planned
 * pauses, not the clock: after a night asleep a laptop must not give up in its first second awake.
 */
export class Patience {
  private trouble = 0;
  private incidents = 0;

  constructor(private readonly o: PatienceOptions) {}

  /** After a failure: the pause in ms, or `undefined` if it is time to give up. */
  failed(attemptMs: number, retryAfterMs = 0): number | undefined {
    this.trouble += Math.min(attemptMs, this.o.timeoutMs);
    if (this.trouble >= this.o.giveUpAfterMs) return undefined;
    const step = Math.min(this.o.maxDelayMs ?? 30000, (this.o.baseDelayMs ?? 1000) * 2 ** this.incidents++);
    const pause = Math.max(retryAfterMs, step / 2 + (this.o.random ?? Math.random)() * (step / 2));
    this.trouble += pause;
    return pause;
  }

  /** Something got through. */
  worked(): void {
    this.trouble = 0;
    this.incidents = 0;
  }
}

export interface SendOptions extends PatienceOptions {
  /** Pieces at the same time. */
  parallel: number;
  signal?: AbortSignal;
  /** A pause of `ms` begins. */
  onWait?: (ms: number) => void;
}

/** Tries of a piece for which the portal reports a different content than was sent. */
const MAX_INTEGRITY_TRIES = 3;
/** Pieces this quick, as a part of the time limit, three in a row: one more at a time. */
export const QUICK = 0.25;
/** A failed attempt without any answer that took longer than this part of the time limit: too slow. */
export const SLOW = 0.35;

interface Outcome {
  i: number;
  began: number;
  ms: number;
  failure?: { error: unknown };
}

/**
 * Run `send` for every number until all have succeeded. Settles only when no `send` is running any
 * more. Rejects with the error that ended it, or with `S5AbortError` if `signal` fired.
 */
export async function sendAll(
  numbers: number[],
  send: (i: number, signal: AbortSignal) => Promise<void>,
  o: SendOptions
): Promise<void> {
  throwIfAborted(o.signal, "write");
  const queue = [...numbers];
  const running = new Map<number, Promise<Outcome>>();
  const integrityTries = new Map<number, number>();
  const patience = new Patience(o);
  const stop = new AbortController();
  const unlink = linkAbort(o.signal, stop);

  let limit = o.parallel;
  let quickInARow = 0;
  let pauseUntil = 0;
  /** After an incident one piece goes first, until a request that began after it has succeeded. */
  let careful = false;
  // Order of events, to know which requests were under way when something failed.
  let events = 0;
  let incidentAt = 0;

  const start = (i: number) => {
    const began = ++events;
    const at = Date.now();
    const outcome = (failure?: { error: unknown }): Outcome => ({ i, began, ms: Math.max(0, Date.now() - at), failure });
    running.set(i, send(i, stop.signal).then(() => outcome(), (error) => outcome({ error })));
  };

  const succeeded = (r: Outcome) => {
    patience.worked();
    if (r.began > incidentAt) careful = false;
    quickInARow = r.ms <= QUICK * o.timeoutMs ? quickInARow + 1 : 0;
    if (limit < o.parallel && quickInARow >= 3) {
      limit++;
      quickInARow = 0;
    }
  };

  const failed = (r: Outcome, error: unknown) => {
    const e = error as { retryable?: unknown; retryAfterMs?: number };
    let again = e?.retryable === true && !isS5AbortError(error);
    if (isS5PortalError(error) && error.reason === "integrity") {
      const tries = (integrityTries.get(r.i) ?? 0) + 1;
      integrityTries.set(r.i, tries);
      again = tries < MAX_INTEGRITY_TRIES;
    }
    if (!again) throw error;

    queue.unshift(r.i);
    quickInARow = 0;
    const retryAfterMs = typeof e.retryAfterMs === "number" ? e.retryAfterMs : 0;
    if (r.began < incidentAt) {
      // It was under way when the others failed: the same incident. Only a longer wish of the portal counts.
      pauseUntil = Math.max(pauseUntil, Date.now() + retryAfterMs);
      return;
    }
    incidentAt = ++events;
    careful = true;
    let attemptMs = r.ms;
    // No answer after a long time: the line is too slow for this many at once, whoever cut the request
    // (our limit, a proxy, the browser). With fewer at a time each gets more of it, so start counting anew.
    const noAnswer = isS5PortalError(error) && error.status === undefined && error.attempts.some((a) => !a.skipped);
    if (noAnswer && r.ms >= SLOW * o.timeoutMs && limit > 1) {
      limit = 1;
      patience.worked();
      attemptMs = 0;
    }
    const pause = patience.failed(attemptMs, retryAfterMs);
    if (pause === undefined) throw error;
    pauseUntil = Date.now() + pause;
    o.onWait?.(pause);
  };

  try {
    while (queue.length > 0 || running.size > 0) {
      const pause = pauseUntil - Date.now();
      const room = () => running.size < (careful ? 1 : limit);
      while (pause <= 0 && queue.length > 0 && room()) start(queue.shift()!);

      const next: Array<Promise<Outcome | undefined>> = [...running.values()];
      const nap = new AbortController();
      const unlinkNap = linkAbort(stop.signal, nap);
      if (pause > 0 && queue.length > 0 && room()) {
        next.push(abortableSleep(pause, nap.signal, "write").then(() => undefined, () => undefined));
      }
      const r = await Promise.race(next);
      unlinkNap();
      nap.abort();
      if (r) running.delete(r.i);
      throwIfAborted(o.signal, "write");
      if (!r) continue;
      if (r.failure) failed(r, r.failure.error);
      else succeeded(r);
    }
  } catch (e) {
    throw o.signal?.aborted ? new S5AbortError("write", o.signal.reason) : e;
  } finally {
    unlink();
    stop.abort(new Error("the upload has ended"));
    await Promise.all(running.values());
  }
}
