import { describe, expect, test } from "vitest";
import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { S5UserIdentity } from "../../src/identity/identity.js";
import { localStateKey, recoveryPhrase } from "../../src/indexd/phrase.js";
import { hex } from "../../src/indexd/records.js";
import { realCrypto as crypto } from "./helpers/fast-crypto.js";

/**
 * FROZEN. Never make these again: another phrase means another App Key, and everything a user has
 * stored would be out of reach. If this test fails, the code is wrong. (Made on 2026-12-29; the
 * phrases are accepted by validateRecoveryPhrase of @siafoundation/sia-storage 0.2.0.)
 */
const GOLDEN: Array<[seed: string, words: string, localKey: string]> = [
  ["lake snap obvious remain echo toward dynamic cook eating dark enhance into bind global middle",
   "endless write wave average illegal dolphin sense panther elder chase vehicle sea",
   "bf5b905f341e95cefe9051f5b1e6bde691f50b78327601b1d8b42a26afd060db"],
  ["buyer estate why wait duty blend gut believe draw hockey deliver create cost knife money",
   "victory idle render license slam inquiry female cheese champion resemble valley predict",
   "eec351613215ae23946b3a6f0e5daccfd0165c95c27632fd4b2a044f971d2419"],
  ["often lord object burn snow divide smile receive foster journal wrap ounce back duck give",
   "gather either attitude auction toast forget anchor nephew major snake tourist program",
   "f3e7a7c4a5b638fe2c3e5ee4d2fcd63ef0c0c50c772032d06e86554be6dbf7c0"],
];

describe("from the S5 seed to the recovery phrase (D3)", () => {
  // T2.1
  test("golden vectors", async () => {
    expect(GOLDEN).toHaveLength(3);
    for (const [seed, words, localKey] of GOLDEN) {
      const identity = await S5UserIdentity.fromSeedPhrase(seed, crypto);
      expect(recoveryPhrase(identity.portalAccountSeed, crypto)).toBe(words);
      expect(hex(localStateKey(identity.portalAccountSeed, crypto))).toBe(localKey);
      expect(words.split(" ")).toHaveLength(12);
      expect(validateMnemonic(words, wordlist)).toBe(true);
    }
  });
  // T2.2
  test("another seed gives another phrase, the same seed the same one", () => {
    const a = new Uint8Array(32).fill(1), b = new Uint8Array(32).fill(2);
    expect(recoveryPhrase(a, crypto)).toBe(recoveryPhrase(a.slice(), crypto));
    expect(recoveryPhrase(a, crypto)).not.toBe(recoveryPhrase(b, crypto));
    expect(hex(localStateKey(a, crypto))).not.toBe(hex(localStateKey(b, crypto)));
  });
  test("a sub-seed of the wrong length is refused, not stretched", () => {
    expect(() => recoveryPhrase(new Uint8Array(16), crypto)).toThrow();
  });
});
