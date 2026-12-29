/**
 * Numbers of 2^31 and more (beta.59, F2). The old code used 32-bit operators, so the size in the
 * address of a file of 2 GiB or more came out wrong.
 */
import { describe, expect, test } from "vitest";
import { decodeLittleEndian, encodeLittleEndian } from "../../src/util/little_endian.js";
import { BlobIdentifier } from "../../src/identifier/blob.js";

/** The code up to beta.58: right for everything below 2^31, and what is stored was made with it. */
function encodeBeta58(value: number, length: number): Uint8Array {
  const buffer = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    buffer[i] = value & 0xff;
    value = value >> 8;
  }
  return buffer;
}

describe("encodeLittleEndian", () => {
  test("T1.1 numbers up to the largest safe one survive the round trip", () => {
    for (const n of [2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1, 90e9, 2 ** 40 + 5, Number.MAX_SAFE_INTEGER]) {
      expect(decodeLittleEndian(encodeLittleEndian(n, 8))).toBe(n);
    }
    expect([...encodeLittleEndian(2 ** 32 + 1, 8)]).toEqual([1, 0, 0, 0, 1, 0, 0, 0]);
  });

  test("T1.2 below 2^31, and for negative numbers, the bytes are the ones of beta.58", () => {
    const values = [0, 1, 66, 127, 255, 256, 65535, 262144, 33554432, 2 ** 31 - 1, -1, -2, -256, -257, -70000];
    for (let i = 0; i < 2000; i++) values.push(Math.floor(Math.random() * 2 ** 31));
    for (const v of values) for (const length of [4, 8, 24, 32]) {
      expect(Buffer.from(encodeLittleEndian(v, length)).equals(Buffer.from(encodeBeta58(v, length))), `${v}/${length}`).toBe(true);
    }
  });

  test("T1.3 the address of a file of 2 GiB and more keeps its size", () => {
    const hash = new Uint8Array(33).fill(7);
    hash[0] = 0x1e;
    for (const size of [2 ** 31, 3e9, 90e9]) {
      expect(BlobIdentifier.decode(new BlobIdentifier(hash, size).toBase58()).size).toBe(size);
    }
  });
});
