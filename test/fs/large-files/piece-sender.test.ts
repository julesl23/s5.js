/**
 * Sending many pieces (beta.59): how many at once, whose turn after trouble, when to go slower, when
 * to give up. Times are scaled down: a time limit of 400 ms here stands for 280 s.
 */
import { describe, expect, test } from "vitest";
import { sendAll, type SendOptions } from "../../../src/fs/piece-sender.js";
import { S5PortalError } from "../../../src/identity/errors.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const portalError = (o: { status?: number; retryAfterMs?: number; reason?: any; skipped?: boolean } = {}) =>
  new S5PortalError("Failed to upload blob: test", {
    reason: o.reason ?? "transient", operation: "upload", status: o.status, retryAfterMs: o.retryAfterMs,
    attempts: [{ portal: "p", outcome: "transient", status: o.status, ...(o.skipped ? { skipped: true } : {}) }],
  });

const base: SendOptions = { parallel: 3, timeoutMs: 400, giveUpAfterMs: 5000, baseDelayMs: 40, maxDelayMs: 200, random: () => 1 };

/** Runs `script(piece, n-th request)` for every request and keeps a diary. */
function recorder(script: (i: number, n: number, signal: AbortSignal) => Promise<void> | void) {
  const log: Array<{ i: number; from: number; to?: number; ok?: boolean }> = [];
  let running = 0;
  const r = {
    log, mostAtOnce: 0, get running() { return running; }, t0: Date.now(),
    send: async (i: number, signal: AbortSignal) => {
      const entry: any = { i, from: Date.now() - r.t0 };
      const n = log.push(entry) - 1;
      r.mostAtOnce = Math.max(r.mostAtOnce, ++running);
      try { await script(i, n, signal); entry.ok = true; } finally { running--; entry.to = Date.now() - r.t0; }
    },
    done: () => log.filter((e) => e.ok).map((e) => e.i).sort((a, b) => a - b),
    atOnce: (t: number) => log.filter((e) => e.from <= t && (e.to ?? Infinity) > t).length,
  };
  return r;
}
const untilAborted = (signal: AbortSignal) => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

describe("sendAll", () => {
  test("T4.3 sends every piece once, never more than `parallel` at a time", async () => {
    for (const parallel of [1, 3, 6]) {
      const r = recorder(() => sleep(10) as Promise<void>);
      await sendAll(range(12), r.send, { ...base, parallel });
      expect(r.done()).toEqual(range(12));
      expect(r.log).toHaveLength(12);
      expect(r.mostAtOnce).toBe(parallel);
    }
    await sendAll([], async () => { throw new Error("never"); }, base);
  });

  test("T4.4 a lost connection: only that piece again, after a pause, before the others", async () => {
    const r = recorder(async (i, n) => { if (i === 1 && n < 3) { await sleep(5); throw portalError(); } await sleep(20); });
    const waits: number[] = [];
    await sendAll(range(9), r.send, { ...base, onWait: (ms) => waits.push(ms) });
    expect(r.done()).toEqual(range(9));
    expect(r.log).toHaveLength(10);
    expect(waits).toEqual([40]);
    const failed = r.log.find((e) => !e.ok)!;
    const next = r.log.filter((e) => e.from >= failed.to!);
    expect(next[0].i).toBe(1);
    expect(next[0].from - failed.to!).toBeGreaterThanOrEqual(38);
    expect(next[1].from).toBeGreaterThanOrEqual(next[0].to!); // one goes first, the rest follow it
  });

  test("T4.4 Retry-After: nobody sends during the pause, also if an older request succeeds meanwhile", async () => {
    const r = recorder(async (i, n) => {
      if (n === 1) { await sleep(10); throw portalError({ reason: "busy", status: 503, retryAfterMs: 250 }); }
      await sleep(n === 0 ? 60 : 5);
    });
    await sendAll(range(8), r.send, base);
    const failed = r.log[1];
    expect(r.log.filter((e) => e.from > failed.to! && e.from < failed.to! + 245)).toEqual([]);
    expect(r.done()).toEqual(range(8));
  });

  test("three requests that fail together are one incident; pauses grow only from one incident to the next", async () => {
    const waits: number[] = [];
    let t0 = 0;
    const r = recorder(async () => { t0 ||= Date.now(); await sleep(5); if (Date.now() - t0 < 200) throw portalError(); });
    await sendAll(range(4), r.send, { ...base, onWait: (ms) => waits.push(ms) });
    expect(waits).toEqual([40, 80, 160]);
    expect(r.log.filter((e) => !e.ok)).toHaveLength(5); // three together, then one, then one
  });

  test("T4.5 too slow: one at a time, whoever cut the request; faster again after three quick pieces", async () => {
    for (const cut of ["by the time limit", "by the other side"]) {
      let slow = true;
      const r = recorder(async (_i, n) => {
        if (n < 3) { await sleep(cut === "by the time limit" ? 400 : 180); throw portalError(); }
        if (slow) expect(r.running).toBe(1);
        await sleep(20);
        if (n === 5) slow = false;
      });
      await sendAll(range(20), r.send, base);
      expect(r.done()).toEqual(range(20));
      expect(r.atOnce(r.log[r.log.length - 4].from)).toBeGreaterThan(1);
    }
  });

  test("T4.5 a quick failure, or one with an answer, is not taken for a slow line", async () => {
    for (const [ms, status] of [[5, undefined], [180, 502]] as const) {
      const r = recorder(async (_i, n) => { await sleep(n === 0 ? ms : 10); if (n === 0) throw portalError({ status }); });
      await sendAll(range(12), r.send, base);
      expect(r.atOnce(r.log[r.log.length - 4].from)).toBeGreaterThan(1);
    }
  });

  test("T4.6 a refusal ends everything at once: others are stopped, nothing runs on, the error is the portal's", async () => {
    const refusal = portalError({ reason: "rejected", status: 413 });
    const r = recorder(async (_i, n, signal) => { if (n === 1) { await sleep(10); throw refusal; } await untilAborted(signal); });
    const e = await sendAll(range(9), r.send, base).then(() => undefined, (x) => x);
    expect(e).toBe(refusal);
    expect([r.log.length, r.running]).toEqual([3, 0]);
  });

  test("T4.13 settles only when the last request has really ended", async () => {
    for (const end of ["refused", "cancelled"]) {
      const stop = new AbortController();
      const r = recorder(async (_i, n, signal) => {
        if (n === 1 && end === "refused") { await sleep(10); throw portalError({ reason: "rejected", status: 401 }); }
        await untilAborted(signal).catch(() => sleep(60)); // a request that needs time to end
        throw portalError();
      });
      const p = sendAll(range(9), r.send, { ...base, signal: stop.signal }).catch((x) => x.code);
      if (end === "cancelled") setTimeout(() => stop.abort(), 10);
      expect([end, await p, r.running]).toEqual([end, end === "refused" ? "S5_PORTAL_ERROR" : "S5_ABORTED", 0]);
    }
  });

  test("a wrong answer of the portal is tried three times", async () => {
    const wrong = () => portalError({ reason: "integrity", status: 200 });
    const twice = recorder(async (_i, n) => { if (n < 2) throw wrong(); });
    await sendAll([0], twice.send, base);
    const always = recorder(async () => { throw wrong(); });
    expect(await sendAll([0], always.send, base).catch((e) => e.reason)).toBe("integrity");
    expect(always.log).toHaveLength(3);
  });

  test("T4.7 gives up after so much trouble in a row; a piece that gets through starts the count again", async () => {
    const never = recorder(async () => { throw portalError(); });
    const t = Date.now();
    const e = await sendAll(range(5), never.send, { ...base, parallel: 1, giveUpAfterMs: 500 }).catch((x) => x);
    expect(e.code).toBe("S5_PORTAL_ERROR");
    expect(never.log.length).toBe(6); // pauses of 40, 80, 160, 200 (480 so far) and 200: over the limit
    expect(Date.now() - t).toBeGreaterThan(650);

    const sometimes = recorder(async (_i, n) => { if (n % 5 !== 4) throw portalError(); });
    await sendAll(range(4), sometimes.send, { ...base, parallel: 1, giveUpAfterMs: 500 });
    expect(sometimes.done()).toEqual(range(4)); // 4 times 480 ms of trouble
  });

  test("T4.7 a request during which the computer slept counts as its time limit at most", async () => {
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      const r = recorder(async (_i, n) => { if (n === 0) { offset = 8 * 3600_000; throw portalError(); } });
      await sendAll([0, 1], r.send, { ...base, parallel: 1, giveUpAfterMs: 1000 });
      expect(r.done()).toEqual([0, 1]);
    } finally { Date.now = realNow; }
  });

  test("T4.8 cancelling stops requests and pauses, and says so", async () => {
    for (const during of ["request", "pause"]) {
      const stop = new AbortController();
      const reason = new Error("closed");
      const r = recorder(async (_i, _n, signal) => { if (during === "pause") throw portalError({ retryAfterMs: 60000 }); await untilAborted(signal); });
      const p = sendAll(range(5), r.send, { ...base, giveUpAfterMs: 1e9, signal: stop.signal }).catch((x) => x);
      setTimeout(() => stop.abort(reason), 30);
      const e = await p;
      expect([e.code, e.cause, r.running]).toEqual(["S5_ABORTED", reason, 0]);
      expect(Date.now() - r.t0).toBeLessThan(1000);
    }
    const stopped = new AbortController();
    stopped.abort();
    const r = recorder(() => {});
    expect((await sendAll([0], r.send, { ...base, signal: stopped.signal }).catch((x) => x)).code).toBe("S5_ABORTED");
    expect(r.log).toEqual([]);
  });

  test("T4.13 a long signal keeps no listeners and no timer is left", async () => {
    const life = new AbortController();
    let listeners = 0;
    const add = life.signal.addEventListener.bind(life.signal), remove = life.signal.removeEventListener.bind(life.signal);
    (life.signal as any).addEventListener = (...a: any) => { listeners++; (add as any)(...a); };
    (life.signal as any).removeEventListener = (...a: any) => { listeners--; (remove as any)(...a); };
    const timers = () => (process as any).getActiveResourcesInfo().filter((x: string) => x === "Timeout").length;
    const before = timers();
    const r = recorder(async (_i, n) => { if (n === 1) throw portalError(); });
    await sendAll(range(6), r.send, { ...base, signal: life.signal });
    expect([listeners, timers()]).toEqual([0, before]);
  });
});
