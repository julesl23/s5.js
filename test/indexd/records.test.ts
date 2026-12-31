import { describe, expect, test } from "vitest";
import { createRegistryEntry } from "../../src/registry/entry.js";
import { beats, blobOf, decodeRecord, encodeBlobRecord, encodeRegistryRecord, hex, signedEntry, unhex } from "../../src/indexd/records.js";
import { realCrypto as crypto } from "./helpers/fast-crypto.js";

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);

describe("records in the metadata of our objects (D4.1, D7.2)", () => {
  // T3.1. FROZEN: other devices, and later releases, read these bytes.
  test("blob record: golden bytes", () => {
    const record = encodeBlobRecord(fill(32, 0xab), 1_234_567_890_123);
    expect(hex(record)).toBe("53354a530101" + "ab".repeat(32) + "cb04fb711f010000");
    expect(decodeRecord(record)).toEqual({ kind: "blob", hash: fill(32, 0xab), size: 1_234_567_890_123 });
  });

  // T4.1
  test("registry record: golden bytes; the largest entry fits into 984 bytes (1,024 with the 40 that encrypting adds)", async () => {
    const pair = await crypto.newKeyPairEd25519(fill(32, 7));
    const entry = await createRegistryEntry(pair, new Uint8Array([0x1e, ...fill(32, 5)]), 258, crypto);
    const signed = signedEntry(entry, crypto);
    const record = encodeRegistryRecord(signed.bytes, fill(32, 0xcd));
    expect(hex(record)).toBe(
      "53354a530102" + "8c" + // 140 bytes of entry
        "07" + "ed" + "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c" + "0201000000000000" + "21" + "1e" + "05".repeat(32) +
        hex(entry.signature) + "cd".repeat(32)
    );
    expect(hex(entry.signature)).toBe("8053aca02a6680996ed8a6066fc7ba4f6e97906847fe6a28d7972e627f48a7c299f3c2218769bf5a8988f63a639347fe9bd0e5a6f17f871f4ed6662cbd4cb009");
    expect(decodeRecord(record)).toEqual({ kind: "registry", entry: signed.bytes, prev: fill(32, 0xcd) });
    expect(blobOf(entry)).toBe("05".repeat(32));
    const largest = await createRegistryEntry(pair, fill(48, 1), 2 ** 52, crypto);
    const most = encodeRegistryRecord(signedEntry(largest, crypto).bytes, fill(32, 1));
    expect(most.length).toBeLessThanOrEqual(984);
    expect(decodeRecord(most).kind).toBe("registry");
  });

  test("another program's object is foreign; our magic with anything unknown comes from a newer release (R2-8)", () => {
    const blob = encodeBlobRecord(fill(32, 1), 5);
    for (const other of [new Uint8Array(0), new Uint8Array([1, 2, 3]), new TextEncoder().encode("S5J"), new TextEncoder().encode("s5js....")]) expect(decodeRecord(other).kind).toBe("foreign");
    const change = (at: number, to: number) => { const c = blob.slice(); c[at] = to; return c; };
    expect(decodeRecord(change(4, 2)).kind).toBe("newer");
    expect(decodeRecord(change(5, 3)).kind).toBe("newer");
    expect(decodeRecord(new Uint8Array([...blob, 0])).kind).toBe("newer");
    expect(decodeRecord(blob.slice(0, 4)).kind).toBe("newer");
  });

  test("which of two entries counts depends on them alone (D7.3)", async () => {
    const pair = await crypto.newKeyPairEd25519(fill(32, 7));
    const make = async (revision: number, b: number) => signedEntry(await createRegistryEntry(pair, new Uint8Array([0x1e, ...fill(32, b)]), revision, crypto), crypto);
    const [r2, r10a, r10b] = [await make(2, 9), await make(10, 1), await make(10, 2)];
    expect(beats(r10a, r2)).toBe(true);
    expect(beats(r2, r10a)).toBe(false);
    expect(beats(r10b, r10a)).toBe(true);
    expect(beats(r10a, r10b)).toBe(false);
    expect(beats(r2, r2)).toBe(false);
  });

  test("hex and back", () => {
    const b = crypto.generateSecureRandomBytes(300);
    expect(unhex(hex(b))).toEqual(b);
    expect(hex(b)).toBe(Buffer.from(b).toString("hex"));
  });
});
