/**
 * Texts must come back as they were stored. cbor-x does not do that for two kinds of them:
 * half an emoji (a lone surrogate, left by cutting a string in the middle) comes back as "���", and
 * from 65 bytes on an invisible U+FEFF at the beginning is dropped. File names are such texts. Two names in one
 * folder then became the same one by READING the folder, and the next save lost one of the files.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { decodeS5, encodeS5, s5Decoder } from "../../../src/fs/dirv1/cbor-config.js";

const plain = (bytes: Uint8Array) => s5Decoder.decode(bytes);
const outcome = (f: () => unknown) => {
  try {
    return { value: f() };
  } catch (e) {
    return { error: (e as Error).message };
  }
};

describe("texts are read as they were stored", () => {
  const FEFF = `\ufeff${"n".repeat(80)}`;

  test("(guard) this is what cbor-x makes of them", () => {
    expect(plain(encodeS5("x\ud83d"))).toBe("x\ufffd\ufffd\ufffd");
    expect(plain(encodeS5(FEFF))).toBe("n".repeat(80));
  });

  test("alone, at the beginning, in the middle, at the end", () => {
    for (const t of ["x\ud83d", "\ud83d", "\udc00x", "a\ud83db\udfffc", "😀\ud83d", "\ufeff\ud83d", FEFF, `${FEFF}\ufeff`, `\ufeff${"é".repeat(60)}`]) {
      expect(decodeS5(encodeS5(t))).toBe(t);
    }
  });

  test("as keys and values at every depth; names that differ only there stay different, in their order", () => {
    const value = new Map<any, any>([
      ["x\ud83d", new Uint8Array([0xed, 0xa0, 0xbd])],
      ["b", ["x\ud83c", new Map<any, any>([[3, "x\ud83e"], ["x\ufffd\ufffd\ufffd", 1]])]],
      ["x\ud83c", 2],
      [FEFF, 3],
      ["n".repeat(80), 4],
      ["x\ufffd", 5],
    ]);
    const back = decodeS5(encodeS5(value));
    expect([...back.keys()]).toEqual([...value.keys()]);
    expect(back.get("b")).toEqual(value.get("b"));
    expect([...back.get("x\ud83d")]).toEqual([0xed, 0xa0, 0xbd]);
    expect(encodeS5(back)).toEqual(encodeS5(value));
  });

  test("bytes that only look like such a text are not touched", () => {
    const bytes = new Uint8Array([0x78, 0xed, 0xa0, 0xbd, 0xef, 0xbb, 0xbf, 0x63, 0xed, 0xa0, 0xbd]);
    expect([...decodeS5(encodeS5(["x\ud83d", bytes]))[1]]).toEqual([...bytes]);
  });

  test("inside a tagged value (a Set, for example) the library decides, as before", () => {
    const bytes = encodeS5(new Map<any, any>([["x\ud83d", new Set(["y\ud83d", "z"])]]));
    expect(decodeS5(bytes)).toEqual(new Map([["x\ud83d", plain(bytes).get("x\ufffd\ufffd\ufffd")]]));
  });

  test("everything else is read exactly as before: whole values, broken ones, and any text", () => {
    let seed = 5;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const parts = [[0xed, 0xa0, 0xbd], [0xef, 0xbb, 0xbf], [0x63, 0xed, 0xa0, 0xbd], [0xa1, 0x61, 0x61], [0x82], [0xc1], [0x9f], [0xff], [0x5a, 0xff, 0xff, 0xff, 0xff], [0xbb, 0xff]];
    let same = 0;
    for (let i = 0; i < 20000; i++) {
      const bytes = new Uint8Array(Array.from({ length: 1 + rnd(8) }, () => (rnd(2) ? parts[rnd(parts.length)] : [rnd(256)])).flat());
      const [now, before] = [outcome(() => decodeS5(bytes.slice())), outcome(() => plain(bytes.slice()))];
      expect(Object.keys(now)).toEqual(Object.keys(before));
      // Whatever differs must be such a text: without it both are equal.
      const text = JSON.stringify(now.value, (_, v) => (v instanceof Map ? [...v] : typeof v === "bigint" ? `${v}` : v)) ?? "";
      if (now.error !== undefined || !/\\ud[89a-f]|\ufeff/.test(text)) {
        expect(now).toEqual(before);
        same++;
      }
    }
    expect(same).toBeGreaterThan(10000);
  });
});

test("the CBOR library is one exact version, and that one is installed", () => {
  // Its versions differ in how they read names and numbers, and one of them ends the process.
  const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const wanted = read("../../../package.json").dependencies["cbor-x"];
  expect(wanted).toMatch(/^\d+\.\d+\.\d+$/);
  expect(read("../../../node_modules/cbor-x/package.json").version).toBe(wanted);
  // Written by 1.6.3 and later, read by 1.6.0 as 1294967296.
  expect(decodeS5(encodeS5(-3000000000))).toBe(-3000000000);
});
