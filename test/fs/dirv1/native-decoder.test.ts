/**
 * Phase E: reading a text file must not end the process.
 *
 * `get` first tries every text as CBOR. In Node, cbor-x hands strings to an extension written in C++
 * (cbor-extract), which does not check the first length it is given. A text that begins with "x",
 * "y" or "z" has no length there, or one of thousands or billions of bytes. Up to beta.57 a Node
 * process that read "zebra crossing at noon" some twenty times was gone, without an error that
 * could be caught. Browsers have always used the decoder written in JavaScript.
 */
import { expect, test } from "vitest";
import { isNativeAccelerationEnabled } from "cbor-x/decode";
import { decodeS5 } from "../../../src/fs/dirv1/cbor-config.js";
import { boot } from "../helpers/portal-net.js";

test("TE.1 the C++ extension is not in use", () => {
  expect(decodeS5(new Uint8Array([0x61, 0x61]))).toBe("a");
  expect(isNativeAccelerationEnabled).toBe(false);
});

test("TE.2 texts that begin like a CBOR text with an impossible length are read, again and again", async () => {
  if (isNativeAccelerationEnabled) throw new Error("would end this process");
  const w = await boot();
  const texts = ["zebra crossing at noon", "zebra", "x", "yes, we can do that tomorrow", "z".repeat(300), "x\u00ff"];
  for (const [i, text] of texts.entries()) {
    await w.fs.put(`home/${i}.txt`, text);
    const c = w.cold();
    for (let n = 0; n < 100; n++) expect(await c.get(`home/${i}.txt`)).toBe(text);
  }
});
