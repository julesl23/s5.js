/**
 * From the user's S5 seed to the twelve words the Sia SDK derives the App Key from (D3).
 *
 * FROZEN FOR EVER: the base (S5 sub-seed 65, "storage service accounts"), the two domain strings, the
 * cut to 16 bytes and the English word list. Change one of them, and every user's data is out of
 * reach. A future scheme needs a new domain string and has to try this one first. Guarded by golden
 * vectors in `test/indexd/phrase.test.ts`.
 *
 * Neither the seed nor the words nor the App Key ever leaves the device, is logged, or is returned by
 * an API of this library (B3).
 */
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import type { CryptoImplementation } from "../api/crypto.js";
import { deriveHashString } from "../util/derive_hash.js";

const PHRASE_DOMAIN = "s5js/indexd/recovery-phrase/v1";
const LOCAL_KEY_DOMAIN = "s5js/indexd/local-state-key/v1";
const utf8 = (s: string) => new TextEncoder().encode(s);

/** `accountSeed`: `identity.portalAccountSeed` (32 bytes). */
export function recoveryPhrase(accountSeed: Uint8Array, crypto: CryptoImplementation): string {
  return entropyToMnemonic(deriveHashString(accountSeed, utf8(PHRASE_DOMAIN), crypto).slice(0, 16), wordlist);
}

/** The key everything on this device is encrypted with (D3.2, D5.3). */
export function localStateKey(accountSeed: Uint8Array, crypto: CryptoImplementation): Uint8Array {
  return deriveHashString(accountSeed, utf8(LOCAL_KEY_DOMAIN), crypto);
}
