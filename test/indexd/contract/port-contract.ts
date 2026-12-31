/**
 * What this library relies on in an indexer, as assertions about `SiaPort`. Run against the fake in
 * every test run, and against a real account with `S5_INDEXD_LIVE=1` (T1.5, T7.1). If the live run
 * disagrees, the fake is corrected first, then the code.
 */
import { describe, expect, test } from "vitest";
import { DEFAULT_PROFILE, SHARD_BYTES, SMALL_PROFILE } from "../../../src/indexd/assumed.js";
import { isPortError } from "../../../src/indexd/errors.js";
import type { FeedCursor, FeedEvent, SiaPort } from "../../../src/indexd/port.js";

export interface ContractSetup {
  /** Two views of one account, as from two devices. */
  a: SiaPort;
  b: SiaPort;
  wait(ms: number): Promise<void>;
  /** Wait for a promise, letting time pass. */
  run<T>(p: Promise<T>): Promise<T>;
}
const bytes = (n: number, fill = Math.floor(Math.random() * 256)) => new Uint8Array(n).fill(fill);
const meta = (s: string) => new TextEncoder().encode(s);
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e) => e);

export async function all(port: SiaPort, after?: FeedCursor): Promise<FeedEvent[]> {
  const out: FeedEvent[] = [];
  for (;;) {
    const page = await port.list(after, 500);
    out.push(...page);
    if (page.length < 500) return out;
    after = page.at(-1);
  }
}

export function portContract(name: string, setup: () => Promise<ContractSetup>): void {
  describe(`what is relied on in an indexer: ${name}`, () => {
    test("quota is counted per slab, before redundancy, and comes back with the last object (N1, N4)", async () => {
      const { a, wait, run } = await setup();
      const used = async () => (await run(a.account())).usedBytes;
      const start = await used();
      const small = await run(a.send(Array.from({ length: 10 }, (_, i) => ({ data: bytes(1000, i), metadata: meta(`q${i}`) })), SMALL_PROFILE));
      for (const o of small) await run(a.pin(o));
      await wait(5000);
      expect(await used()).toBe(start + SMALL_PROFILE.data * SHARD_BYTES);
      const [big] = await run(a.send([{ data: bytes(1), metadata: meta("one byte") }], DEFAULT_PROFILE));
      await run(a.pin(big));
      await wait(5000);
      expect(await used()).toBe(start + (SMALL_PROFILE.data + DEFAULT_PROFILE.data) * SHARD_BYTES);
      for (const o of small.slice(0, 9)) await run(a.remove(o.id));
      await run(a.remove(big.id));
      await wait(5000);
      expect(await used()).toBe(start + SMALL_PROFILE.data * SHARD_BYTES);
      await run(a.remove(small[9].id));
      await wait(5000);
      expect(await used()).toBe(start);
    }, 600_000);

    test("a slab that was never pinned to an object stays charged until it is pruned (R2-20)", async () => {
      const { a, wait, run } = await setup();
      const start = (await run(a.account())).usedBytes;
      await run(a.send([{ data: bytes(100), metadata: meta("left") }], SMALL_PROFILE));
      await run(a.prune());
      expect((await run(a.account())).usedBytes).toBeGreaterThan(start);
      await wait(2000);
      await run(a.prune(Date.now() + 1000));
      await wait(2000);
      expect((await run(a.account())).usedBytes).toBe(start);
    }, 600_000);

    test("pinning again changes nothing; pinning after a delete brings the object back (N2)", async () => {
      const { a, b, wait, run } = await setup();
      const [o] = await run(a.send([{ data: bytes(100, 7), metadata: meta("again") }], SMALL_PROFILE));
      await run(a.pin(o));
      await wait(6000);
      const first = (await run(all(b))).find((e) => e.id === o.id)!;
      await run(a.pin(o));
      await wait(6000);
      const second = (await run(all(b))).filter((e) => e.id === o.id);
      expect(second).toHaveLength(1);
      expect(second[0].object!.createdAt).toBe(first.object!.createdAt);
      await run(a.remove(o.id));
      expect(await run(b.exists(o.id))).toBe(false);
      await run(a.pin(o));
      expect(await run(b.exists(o.id))).toBe(true);
      expect(await run(b.read(o.id))).toEqual(bytes(100, 7));
      await run(a.remove(o.id));
    }, 600_000);

    test("of several deletes exactly one succeeds, the others learn that it is gone (N3)", async () => {
      const { a, b, run } = await setup();
      for (const n of [2, 4, 8]) {
        const [o] = await run(a.send([{ data: bytes(10), metadata: meta("del") }], SMALL_PROFILE));
        await run(a.pin(o));
        const answers = await run(Promise.all(Array.from({ length: n }, (_, i) => failure((i % 2 ? a : b).remove(o.id)))));
        expect(answers.filter((e) => e === undefined)).toHaveLength(1);
        for (const e of answers) if (e) expect(isPortError(e, "gone")).toBe(true);
      }
      expect(isPortError(await run(failure(a.read("ab".repeat(32)))), "gone")).toBe(true);
      expect(await run(a.exists("ab".repeat(32)))).toBe(false);
    }, 600_000);

    test("the feed: one line per object, later than the change, moved by every change; delete lines stay (N5, D5.6)", async () => {
      const { a, b, wait, run } = await setup();
      const [x, y] = await run(a.send([{ data: bytes(10, 1), metadata: meta("x") }, { data: bytes(10, 2), metadata: meta("y") }], SMALL_PROFILE));
      await run(a.pin(x));
      await wait(6000);
      await run(a.pin(y));
      await wait(6000);
      const list = await run(all(b));
      const at = (id: string, l = list) => l.findIndex((e) => e.id === id);
      expect(at(x.id)).toBeGreaterThanOrEqual(0);
      expect(at(x.id)).toBeLessThan(at(y.id));
      expect(new TextDecoder().decode(list[at(x.id)].object!.metadata)).toBe("x");
      const cursor = list.at(-1)!;
      await run(a.pin(x));
      await wait(6000);
      expect((await run(all(b, cursor))).map((e) => e.id)).toContain(x.id);
      const later = await run(all(b));
      expect(at(x.id, later)).toBeGreaterThan(at(y.id, later));
      await run(a.remove(x.id));
      await run(a.remove(y.id));
      await wait(6000);
      for (const l of [await run(all(b, cursor)), await run(all(b))]) for (const o of [x, y]) expect(l.find((e) => e.id === o.id)).toMatchObject({ deleted: true });
    }, 600_000);

    test("a page continues exactly behind its cursor", async () => {
      const { a, b, wait, run } = await setup();
      const objects = await run(a.send(Array.from({ length: 7 }, (_, i) => ({ data: bytes(10, i), metadata: meta(`p${i}`) })), SMALL_PROFILE));
      for (const o of objects) await run(a.pin(o));
      await wait(6000);
      // Only the end of it: a real account may list thousands of deleted objects before.
      const lines = await run(all(b));
      const start = Math.max(0, lines.length - 25);
      const whole = lines.slice(start).map((e) => e.id);
      const paged: string[] = [];
      let after: FeedCursor | undefined = start ? lines[start - 1] : undefined;
      for (;;) { const p = await run(b.list(after, 3)); paged.push(...p.map((e) => e.id)); if (p.length < 3) break; after = p.at(-1); }
      expect(paged).toEqual(whole);
      expect(new Set(paged).size).toBe(paged.length);
      for (const o of objects) await run(a.remove(o.id));
    }, 600_000);

    test("objects packed together share a slab, and the listing says so (R2-19)", async () => {
      const { a, wait, run } = await setup();
      const objects = await run(a.send([{ data: bytes(100, 1), metadata: meta("s1") }, { data: bytes(200, 2), metadata: meta("s2") }], SMALL_PROFILE));
      for (const o of objects) await run(a.pin(o));
      await wait(6000);
      const lines: Awaited<ReturnType<SiaPort["listSlabs"]>> = [];
      for (let after: FeedCursor | undefined; ; ) { const p = await run(a.listSlabs(after, 500)); lines.push(...p); if (p.length < 500) break; after = p.at(-1); }
      const [s1, s2] = objects.map((o) => lines.find((l) => l.id === o.id)!.slabs!);
      expect(s1[0].slab).toBe(s2[0].slab);
      expect(s1[0]).toMatchObject({ length: 100, slabBytes: SMALL_PROFILE.data * SHARD_BYTES });
      for (const o of objects) await run(a.remove(o.id));
    }, 600_000);

    test("an empty object is refused, and so is metadata over 984 bytes, which are 1,024 once encrypted (N6)", async () => {
      const { a, run } = await setup();
      expect(await run(failure(a.send([{ data: new Uint8Array(0), metadata: meta("empty") }], SMALL_PROFILE).then((os) => a.pin(os[0]))))).toBeDefined();
      expect(await run(failure(a.send([{ data: bytes(10), metadata: bytes(985) }], SMALL_PROFILE).then((os) => a.pin(os[0]))))).toBeDefined();
      const [o] = await run(a.send([{ data: bytes(10), metadata: bytes(984) }], SMALL_PROFILE));
      await run(a.pin(o));
      await run(a.remove(o.id));
    }, 600_000);
  });
}
