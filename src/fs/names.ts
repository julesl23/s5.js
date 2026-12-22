import { readBack } from "./dirv1/cbor-config.js";
import { wellFormed } from "./hamt/utils.js";

/**
 * Names that change when they are stored. Half an emoji, as left by cutting a string in the middle,
 * has no UTF-8 form: readers make `���` or `�` of it, each its own way. And some drop an invisible
 * U+FEFF at the beginning of a long name. A file saved under such a name could not be found under
 * it, or took the place of another file.
 */

/** Does every reader get this name back as it is? Nothing new is created under one that changes. */
export function isStorable(name: string): boolean {
  return readBack(name) === name;
}

/**
 * What an entry that an app calls `name` may be stored as: exactly that first, then what earlier
 * releases made of it when they read the folder and saved it again (`���`, or `�`).
 */
export function storedForms(name: string): string[] {
  return isStorable(name) ? [name] : [...new Set([name, readBack(name), wellFormed(name)])];
}
