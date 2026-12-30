/**
 * The peers an app gets when it names none (security review 2026-12-30). `s5.vup.dev` and `s5.garden`
 * expired in autumn 2026 and are about to be released: whoever registers one would be a peer of every
 * app that relies on the defaults.
 */
import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { DEFAULT_INITIAL_PEERS } from "../src/s5.js";

describe("built-in peers", () => {
  test("none is on a domain that has lapsed", () => {
    expect(DEFAULT_INITIAL_PEERS.length).toBeGreaterThan(0);
    for (const uri of DEFAULT_INITIAL_PEERS) {
      expect(uri).toMatch(/^wss:\/\/z[1-9A-HJ-NP-Za-km-z]+@[a-z0-9.-]+\/s5\/p2p$/);
      expect(uri).not.toMatch(/s5\.vup\.dev|s5\.garden/);
    }
  });

  test("the test configuration names none either", () => {
    expect(readFileSync("test/test-config.js", "utf8")).not.toMatch(/s5\.vup\.dev|s5\.garden/);
  });
});
