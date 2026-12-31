import { createRegistryEntry, serializeRegistryEntry } from "../../../src/registry/entry.js";
import { SMALL_PROFILE } from "../../../src/indexd/assumed.js";
import { encodeRegistryRecord, hex, NO_ENTRY, unhex } from "../../../src/indexd/records.js";
import { blake3 } from "@noble/hashes/blake3";
import type { Device } from "./core.js";
import { fastCrypto } from "./fast-crypto.js";

export interface TestEntry { bytes: Uint8Array; id: string; key: string; revision: number }
/** A signed entry of key number `key` that points at the blob whose hash is `blob`. */
export async function makeEntry(revision: number, blob = "05".repeat(32), key = 1): Promise<TestEntry> {
  const pair = await fastCrypto.newKeyPairEd25519(new Uint8Array(32).fill(key));
  const entry = await createRegistryEntry(pair, new Uint8Array([0x1e, ...unhex(blob)]), revision, fastCrypto);
  const bytes = serializeRegistryEntry(entry);
  return { bytes, id: hex(blake3(bytes)), key: hex(entry.pk), revision };
}
/** Store a record directly, as an upload would. Answers the object ID. */
export async function pinEntry(d: Device, e: TestEntry, prev?: TestEntry): Promise<string> {
  const [o] = await d.raw.send([{ data: e.bytes, metadata: encodeRegistryRecord(e.bytes, prev ? unhex(prev.id) : NO_ENTRY) }], SMALL_PROFILE);
  await d.raw.pin(o);
  return o.id;
}
