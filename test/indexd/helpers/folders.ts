import { DirV1Serialiser } from "../../../src/fs/dirv1/serialisation.js";
import type { DirV1, FileRef } from "../../../src/fs/dirv1/types.js";
import { change, emptyFolder, type EntryKey, type Ref } from "../../../src/indexd/listing.js";
import { unhex } from "../../../src/indexd/records.js";
import { hashOf, text } from "./core.js";

/** Parts of large folders, by hash. */
export class PartStore {
  readonly blobs = new Map<string, Uint8Array>();
  reads: string[] = [];
  parts = async (h: string): Promise<Uint8Array> => { this.reads.push(h); const b = this.blobs.get(h); if (!b) throw new Error(`no part ${h}`); return b.slice(); };
  keep = async (b: Uint8Array): Promise<string> => { const h = hashOf(b); this.blobs.set(h, b); return h; };
  async make(from: DirV1 | undefined, changes: Array<[EntryKey, Ref | undefined]>): Promise<DirV1> {
    const { dir } = await change(from, changes, this.parts, this.keep, false);
    return DirV1Serialiser.deserialise(DirV1Serialiser.serialise(dir)); // as every reader gets it
  }
}
export const file = (content: string, more: Partial<FileRef> = {}): FileRef => ({ hash: unhex(hashOf(text(content))), size: content.length, media_type: "text/plain", timestamp: 1766311200, ...more });
export const secret = (content: string, key: number, more: Partial<FileRef> = {}): FileRef => ({
  hash: unhex(hashOf(text(`${key} ${content}`))), size: content.length, media_type: "text/plain", timestamp: 1766311200,
  extra: new Map([["encryption", { algorithm: "xchacha20-poly1305", key: Array(32).fill(key), plaintextHash: Array.from(unhex(hashOf(text(content)))) } as any]]), ...more,
});
export const folder = (n: number): Ref => ({ link: { type: "mutable_registry_ed25519", publicKey: new Uint8Array(32).fill(n) }, ts_seconds: 1766311200 });
export { emptyFolder };
