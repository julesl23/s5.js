/**
 * T1.12: where WebAssembly cannot start (a strict content security policy), the SAME hash is
 * computed in JavaScript. It used to be a different one: existing files then read as absent.
 */
import { describe, expect, test, vi } from "vitest";

vi.mock("xxhash-wasm", () => ({ default: () => Promise.reject(new Error("wasm is blocked")) }));

import { HAMTHasher } from "../../../src/fs/hamt/utils.js";

describe("T1.12 the hash without WebAssembly", () => {
  test("equals the WebAssembly one for 20,000 names of every kind", async () => {
    const real = (await vi.importActual<any>("xxhash-wasm")).default;
    const { h64 } = await real();
    const hasher = new HAMTHasher();
    await hasher.initialize();
    const names = ["", "a", "f:Übung.txt", "d:文件夹", "f:🚀", "x".repeat(31), "x".repeat(32), "x".repeat(33), "é".repeat(100)];
    for (let i = names.length; i < 20000; i++) names.push(`f:${"abcdefghij".repeat(i % 9)}${i}${i % 7 ? "" : "ü"}`);
    const wrong: string[] = [];
    for (const n of names) if ((await hasher.hashKey(n, 0)) !== h64(n)) wrong.push(n);
    expect(wrong.length).toBe(0);
  });
});
