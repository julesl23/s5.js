/** Large folders in the new form with a tree as deep as a test needs it. */
import { DirV1Serialiser } from "../../../src/fs/dirv1/serialisation.js";
import { decodeS5 } from "../../../src/fs/dirv1/cbor-config.js";
import { HAMT, blobAddress } from "../../../src/fs/hamt/hamt.js";
import type { Entry } from "./old-folder.js";
import { World, bytesOf, hex, publish } from "./portal-net.js";

/** Publish the folder at `path` with these entries and at most `limit` entries per slot. */
export async function writeNewFolder(w: World, path: string, entries: Entry[], limit: number): Promise<HAMT> {
  const tree = await HAMT.fromEntries(w.net as any, entries, { maxInlineEntries: limit });
  await tree.commit();
  const { hash } = await w.net.uploadBlob(new Blob([tree.serialise() as BlobPart]));
  await publish(w, path, DirV1Serialiser.serialise({
    magic: "S5.pro/hamt2",
    header: {
      sharding: {
        type: "hamt",
        config: { bitsPerLevel: 5, maxInlineEntries: limit, hashFunction: 0 },
        root: {
          cid: blobAddress(hash),
          totalEntries: tree.count,
          depth: tree.deepest,
          fileCount: entries.filter(([k]) => k.startsWith("f:")).length,
        },
      },
    },
    dirs: new Map(),
    files: new Map(),
  }));
  return tree;
}

/** The digests of the blobs of the tree at `path`, by level; level 0 is the listing. */
export async function treeBlobsOf(w: World, path: string): Promise<string[][]> {
  const at = (address: Uint8Array) => hex(address.slice(-32));
  const levels: string[][] = [[at(DirV1Serialiser.deserialise(await bytesOf(w, path)).header.sharding!.root!.cid)]];
  for (;;) {
    const next: string[] = [];
    for (const digest of levels.at(-1)!) {
      const blob = decodeS5(w.net.blobs.get(digest)!);
      for (const child of (blob.get("root") ?? blob).get("children")) {
        if (child.get("type") === "node") next.push(at(child.get("cid")));
      }
    }
    if (next.length === 0) return levels;
    levels.push(next);
  }
}
