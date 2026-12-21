/**
 * Certain absence keeps its exact text and gains a type (beta.57, K19/K20).
 *
 * sdk-core detects absence by two exact messages — `Directory "…" does not exist` and
 * `Path not found: …` — and catches `User already has an account on this service!`. All three
 * stay byte-stable; each now also carries a stable `code` so callers can stop parsing text.
 */
import { describe, expect, test } from "vitest";
import { FS5 } from "../../src/fs/fs5.js";
import { FS5Advanced } from "../../src/fs/fs5-advanced.js";
import { isS5PathNotFoundError } from "../../src/fs/errors.js";
import { MockIdentity, RevisionCheckingMockAPI } from "./helpers/revision-mock.js";

async function rejection(p: Promise<unknown>): Promise<any> {
  return p.then((v) => { throw new Error(`expected a rejection, got ${String(v)}`); }, (e) => e);
}

describe("typed certain absence (K19)", () => {
  test("`Directory \"…\" does not exist` keeps its text and carries code S5_PATH_NOT_FOUND", async () => {
    const fs = new FS5(new RevisionCheckingMockAPI() as any, new MockIdentity() as any);
    await fs.ensureIdentityInitialized();
    const err = await rejection(fs.get("home/nope/x.txt", { fresh: true } as any));
    expect(err.message).toMatch(/^Directory ".*" does not exist$/);
    expect(isS5PathNotFoundError(err)).toBe(true);
  });

  test("`Path not found: …` keeps its text and carries code S5_PATH_NOT_FOUND", async () => {
    const fs = new FS5(new RevisionCheckingMockAPI() as any, new MockIdentity() as any);
    await fs.ensureIdentityInitialized();
    await fs.put("home/a/x.txt", "x");
    const err = await rejection(new FS5Advanced(fs).pathToCID("home/a/absent.txt"));
    expect(err.message).toBe("Path not found: home/a/absent.txt");
    expect(isS5PathNotFoundError(err)).toBe(true);
  });
});
