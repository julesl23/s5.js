/**
 * Bytes from a peer are checked before they reach the MessagePack decoder (security review 2026-12-30).
 * The decoder's native part (msgpackr-extract 3.0.3) ends the process on a text whose stated length
 * lies outside the message; a check of every length keeps such a message away from it.
 */
import { describe, expect, test } from "vitest";
import * as msgpackr from "msgpackr";
import { isPlainMsgpack } from "../../src/util/msgpack-check.js";

const bytes = (...b: number[]) => new Uint8Array(b);

describe("isPlainMsgpack", () => {
  test("accepts what S5 peers send: arrays of numbers, bytes and texts", () => {
    const samples: unknown[] = [
      [new Uint8Array(64).fill(7)],
      [10, new Uint8Array(33), new Uint8Array(64), new Uint8Array(300)],
      [3, new Uint8Array(64), 3, 0],
      [1, "text", "ü".repeat(40), "x".repeat(70000), null, true, false, 1.5, -5, 70000, 2 ** 40, -(2 ** 40)],
      [new Uint8Array(70000), [[], [1, [2, [3]]]], new Map([["a", 1]])],
      new Array(20).fill(0),
      new Array(70000).fill(1),
    ];
    for (const s of samples) expect(isPlainMsgpack(new Uint8Array(msgpackr.pack(s)))).toBe(true);
  });

  test("refuses a text or bytes whose stated length lies outside the message", () => {
    const killer = new Uint8Array(306).fill(0x41);
    killer.set([0x91, 0xdb, 0xff, 0xff, 0xff, 0xff]); // the message that ends the process
    expect(isPlainMsgpack(killer)).toBe(false);
    expect(isPlainMsgpack(bytes(0x91, 0xd9, 5, 1, 2))).toBe(false); // str8 of 5, 2 there
    expect(isPlainMsgpack(bytes(0x91, 0xda, 0xff, 0xff, 1))).toBe(false); // str16
    expect(isPlainMsgpack(bytes(0x91, 0xc4, 9, 1))).toBe(false); // bin8
    expect(isPlainMsgpack(bytes(0x91, 0xc5, 0xff, 0xff))).toBe(false); // bin16
    expect(isPlainMsgpack(bytes(0x91, 0xc6, 0xff, 0xff, 0xff, 0xff, 1))).toBe(false); // bin32
    expect(isPlainMsgpack(bytes(0x91, 0xa5, 1, 2))).toBe(false); // fixstr of 5, 2 there
  });

  test("refuses what is cut off, what has bytes left over, and containers that promise too much", () => {
    expect(isPlainMsgpack(bytes())).toBe(false);
    expect(isPlainMsgpack(bytes(0x92, 1))).toBe(false);
    expect(isPlainMsgpack(bytes(0x91, 1, 2))).toBe(false);
    expect(isPlainMsgpack(bytes(0xcd, 1))).toBe(false);
    expect(isPlainMsgpack(bytes(0xdd, 0xff, 0xff, 0xff, 0xff, 1))).toBe(false); // array32
    expect(isPlainMsgpack(bytes(0xdf, 0xff, 0xff, 0xff, 0xff, 1))).toBe(false); // map32
    expect(isPlainMsgpack(bytes(0xc1))).toBe(false); // never used
  });

  test("refuses extension types: S5 does not use them, and they run decoder code of their own", () => {
    expect(isPlainMsgpack(bytes(0x91, 0xd4, 0x72, 1))).toBe(false); // fixext1
    expect(isPlainMsgpack(bytes(0x91, 0xc7, 1, 0x62, 1))).toBe(false); // ext8
    expect(isPlainMsgpack(new Uint8Array(msgpackr.pack([new Date(0)])))).toBe(false); // timestamp
  });

  test("takes no longer for a container that promises four thousand million entries", () => {
    const started = performance.now();
    const big = new Uint8Array(200000).fill(0x90);
    big.set([0xdd, 0xff, 0xff, 0xff, 0xff]);
    expect(isPlainMsgpack(big)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
