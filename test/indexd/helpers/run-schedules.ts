import { test } from "vitest";

/**
 * A long test, spread over test files, because vitest runs files side by side. `SCHEDULES=50000` plays
 * more, `SCHEDULES_FROM` begins at another seed.
 */
export function schedules(name: string, file: number, files: number, perRun: number, play: (seed: number) => Promise<string[]>): void {
  const count = Number(process.env.SCHEDULES ?? perRun);
  const from = Number(process.env.SCHEDULES_FROM ?? 1);
  test(`${name}, part ${file} of ${files}`, async () => {
    for (let seed = from + file - 1; seed < from + count; seed += files) {
      const problems = await play(seed).catch((e: any) => [`threw ${e?.stack ?? e}`]);
      if (problems.length) throw new Error(`seed ${seed}: ${problems.join("; ")}`);
    }
  }, 6 * 3600_000);
}
