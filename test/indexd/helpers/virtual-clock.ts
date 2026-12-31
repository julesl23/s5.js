/**
 * Time that moves only when a test says so. `run(promise)` moves it exactly as far as the promise
 * needs; `advance(ms)` lets hours of use pass in milliseconds.
 */
import { onTestFinished } from "vitest";
import type { Channel, Env } from "../../../src/indexd/env.js";
import { ProcessLocks } from "../../../src/indexd/locks.js";

export const START = Date.UTC(2026, 11, 21, 10, 0, 0); // Monday, 21 December 2026, 10:00 UTC

const realTimeout = globalThis.setTimeout;
interface Timer { at: number; seq: number; work: () => void }

export class VirtualClock {
  /** The true time (the indexer's). */
  time: number;
  private timers = new Set<Timer>();
  private seq = 0;
  /** Everything random in a test comes from here, so that a seed always gives the same run. */
  private state = 1;
  seed(n: number): void { this.state = n >>> 0; }
  random(): number { let t = (this.state = (this.state + 0x6d2b79f5) | 0); t = Math.imul(t ^ (t >>> 15), 1 | t); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  constructor(start = START) { this.time = start; }

  timer(work: () => void, ms: number): () => void {
    const t: Timer = { at: this.time + Math.max(0, ms), seq: this.seq++, work };
    this.timers.add(t);
    return () => void this.timers.delete(t);
  }
  /** FS5 has pauses and times of its own; they follow this clock too, until the test ends. */
  install(): this {
    const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
    if (!(real.setTimeout as any).virtual) onTestFinished(() => { Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout }); Date.now = real.now; });
    const running = new Map<number, () => void>();
    let count = 0;
    const set = (work: (...a: any[]) => void, ms = 0, ...args: any[]) => { const id = ++count; running.set(id, this.timer(() => { running.delete(id); work(...args); }, ms)); return id; };
    Object.assign(globalThis, { setTimeout: Object.assign(set, { virtual: true }), clearTimeout: (id: number) => { running.get(id)?.(); running.delete(id); } });
    Date.now = () => this.time;
    return this;
  }
  sleep(ms: number): Promise<void> { return new Promise((r) => void this.timer(r, ms)); }

  /** Let everything that can go on without time passing go on. */
  async settle(rounds = 6): Promise<void> {
    for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
  }
  private next(until: number): Timer | undefined {
    let best: Timer | undefined;
    for (const t of this.timers) if (t.at <= until && (!best || t.at < best.at || (t.at === best.at && t.seq < best.seq))) best = t;
    return best;
  }
  /** Set by a test that looks for an endless loop: what is run when the same moment lasts too long. */
  onFire?: (time: number) => void;
  private fire(t: Timer): void {
    this.onFire?.(t.at);
    this.timers.delete(t);
    this.time = Math.max(this.time, t.at);
    t.work();
  }
  async advance(ms: number): Promise<void> {
    const until = this.time + ms;
    await this.settle();
    for (let t = this.next(until); t; t = this.next(until)) {
      this.fire(t);
      await this.settle();
    }
    this.time = until;
    await this.settle();
  }
  /** Wait for `promise`, moving time on whenever nothing else is left to do. */
  async run<T>(promise: Promise<T>, limitMs = 90 * 24 * 3600_000): Promise<T> {
    let done = false;
    promise.then(() => (done = true), () => (done = true));
    const until = this.time + limitMs;
    let idle = 0;
    for (;;) {
      await this.settle(done ? 0 : 3);
      if (done) return promise;
      // Real asynchronous work (fake-indexeddb, FS5's own short pauses) gets some real time first.
      if (++idle < 4) continue;
      const t = this.next(until);
      if (t) { this.fire(t); idle = 0; } else {
        await new Promise((r) => realTimeout(r, 2));
        if (idle > 5000) throw new Error("the promise waits for something that is not a timer");
      }
    }
  }
}

/** The surroundings of one device; its tabs share them. */
export class TestSurroundings {
  isOnline = true;
  isMetered = false;
  /** How far this device's clock is ahead of the true time. */
  clockSkew = 0;
  private readonly locks = new ProcessLocks();
  /** The browser gives back the locks of a tab that is gone. (All of them: one tab was open.) */
  releaseLocks(): void { (this.locks as any).held.clear(); }
  private readonly channels = new Map<string, Set<(m: unknown) => void>>();
  private readonly listeners = { hidden: new Set<() => void>(), online: new Set<() => void>() };
  constructor(readonly clock: VirtualClock) {}

  setOnline(online: boolean): void {
    this.isOnline = online;
    if (online) for (const l of this.listeners.online) l();
  }
  /** The user closes the tab. Answers whether the browser would ask "Leave site?". */
  closing(): boolean { return [...this.guards].map((g) => g()).some(Boolean); }
  private readonly guards = new Set<() => boolean>();
  hide(): void { for (const l of [...this.listeners.hidden]) l(); }

  env(): Env & { stop(): void } {
    const { clock } = this;
    const own = new Set<() => void>();
    let stopped = false;
    const surroundings = this;
    return {
      now: () => clock.time + surroundings.clockSkew,
      monotonic: () => clock.time,
      timer(work, ms) {
        const cancel = clock.timer(() => { own.delete(cancel); if (!stopped) work(); }, ms);
        own.add(cancel);
        return () => { own.delete(cancel); cancel(); };
      },
      locks: this.locks,
      channel(name, receive): Channel {
        const set = surroundings.channels.get(name) ?? new Set();
        surroundings.channels.set(name, set);
        set.add(receive);
        return {
          post: (m) => { for (const r of set) if (r !== receive) queueMicrotask(() => set.has(r) && r(structuredClone(m))); },
          close: () => void set.delete(receive),
        };
      },
      online: () => surroundings.isOnline,
      metered: () => surroundings.isMetered,
      listen(what, work) {
        surroundings.listeners[what].add(work);
        return () => void surroundings.listeners[what].delete(work);
      },
      guardClosing(ask) { surroundings.guards.add(ask); return () => void surroundings.guards.delete(ask); },
      random: (n) => Uint8Array.from({ length: n }, () => Math.floor(clock.random() * 256)),
      /** The tab is gone: none of its timers fires any more. */
      stop() { stopped = true; for (const c of own) c(); own.clear(); },
    };
  }
}
