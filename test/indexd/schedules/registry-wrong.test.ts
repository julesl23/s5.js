import { describe, expect, test } from "vitest";
import { play, type Wrong } from "../helpers/schedules.js";

/** The invariants of T4.9 must be able to fail. */
describe("T4.9 catches wrong ways to store", () => {
  for (const [wrong, letter] of [["check by number", "(e)"], ["pointer in place", "(b)"]] as Array<[Wrong, string]>) {
    test(wrong, async () => {
      const found = new Set<string>();
      for (let seed = 1; seed <= 150 && !found.has(letter); seed++) for (const p of (await play(seed, wrong)).problems) found.add(p.slice(0, 3));
      expect([...found]).toContain(letter);
    }, 60_000);
  }
  // Seeds that failed once are kept here.
  test("seeds that failed once", async () => { for (const seed of [820, 1577]) expect([seed, (await play(seed)).problems]).toEqual([seed, []]); });
  test("the schedules do meet the interesting cases", async () => {
    const total = { stored: 0, refused: 0, clashes: 0 };
    for (let seed = 1; seed <= 60; seed++) { const f = await play(seed); total.stored += f.stored; total.refused += f.refused; total.clashes += f.clashes; }
    expect(total.stored).toBeGreaterThan(100);
    expect(total.refused).toBeGreaterThan(10);
    expect(total.clashes).toBeGreaterThan(5);
  }, 60_000);
});
