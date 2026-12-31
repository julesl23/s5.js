import { describe, expect, test } from "vitest";
import { lifeOf, life, settings } from "../helpers/life.js";
import type { Tab } from "../helpers/person.js";

/** The checks of T5.27 must be able to fail. */
describe("T5.27 catches wrong ways to work", () => {
  const until = async (letter: string, sabotage: (t: Tab) => void, seeds = 150) => {
    for (let seed = 1; seed <= seeds; seed++) if ((await lifeOf(seed, { sabotage })).some((p) => p.startsWith(letter))) return seed;
    return undefined;
  };
  const inside = (t: Tab) => (t.s5 as any).inside;

  test("this device's version simply replaces the other one: (b)", async () => {
    expect(await until("(b)", (t) => {
      const f = inside(t).folders;
      f.redoOnto = async (_tx: unknown, _st: unknown, changes: any[]) => ({ set: new Map(changes.map((c) => [c.key, c.after])), conflicts: [], origin: new Map() });
    })).toBeDefined();
  }, 120_000);

  test("the neighbouring folders are not looked at: (b)", async () => {
    expect(await until("(b)", (t) => { inside(t).folders.neighbours = async () => false; })).toBeDefined();
  }, 120_000);

  // 1075: a folder that waited for ever. 1346: a crash in the middle of a flush. 1440: a move whose upload lost a clash.
  // 547: a text in two places, each replaced elsewhere. 102545, with another phrase, is a file moved away and back. (29056, with another phrase: a file moved twice; now in uploads.test.ts.)
  test("seeds that failed once", async () => { for (const seed of [547, 1075, 1346, 1440]) expect([seed, await lifeOf(seed)]).toEqual([seed, []]); }, 60_000);

  test("the schedules do meet the interesting cases", async () => {
    const sum = { conflicts: 0, superseded: 0, refused: 0 };
    for (let seed = 1; seed <= 25; seed++) { const r = await life(seed, settings(seed)); sum.conflicts += r.conflicts; sum.superseded += r.superseded; sum.refused += r.refused; }
    expect(sum.conflicts).toBeGreaterThan(10);
    expect(sum.superseded).toBeGreaterThan(2);
    expect(sum.refused).toBeGreaterThan(10);
  }, 120_000);
});
