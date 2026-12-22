/**
 * T4.14 (guard): the test helper writes the same bytes as the PUBLISHED beta.57 package. Without
 * this, the tests about folders in the old form would only prove something about the helper.
 * The digests were recorded by running the published package on the same entries.
 */
import { describe, expect, test } from "vitest";
import { OldHAMT } from "../helpers/hamt-beta57.js";
import { boot, blobOf, hex } from "../helpers/portal-net.js";
import { Entry, dirRef, fileRef, oldFolderBytes, storeOldTree, writeOldFolder } from "../helpers/old-folder.js";

const BETA57 = {
  split: "f7bea257e697f8b5895ca70e8bb96374cc3c6764589485a3c6f527197fcce82d",
  tree: "b89a9785e3639d42e1c21ffd485334a5b77385ced9b19f00e8749636c92953cc",
  treeUploads: "3e3f9fb435196d86110554f7377d2bf815e1942812fa7f4e35fbf1b1cda4e40d",
};
/** Recorded with the published beta.55: the folder above, after its next save. */
const BETA55_SAVE = "5d3e092193d11cd13ef973716934cea19844a52fdc9a8ee936e5ecbfdcff037d";

describe("T4.14 the helper for old folders equals the published beta.57", () => {
  test("a folder that is split at 1,002 entries: same folder blob (and so the same listing blob)", async () => {
    const w = await boot();
    await w.fs.createDirectory("home", "big");
    const entries: Entry[] = [];
    for (let i = 0; i < 990; i++) entries.push([`f:n${i}.txt`, fileRef(i)]);
    for (let i = 0; i < 12; i++) entries.push([`d:d${i}`, dirRef(i)]);
    await writeOldFolder(w, "home/big", entries);
    expect(await blobOf(w, "home/big")).toBe(BETA57.split);
  });

  test("T4.14b the next save by beta.55 into that folder: same bytes, and they differ in the header", async () => {
    const w = await boot();
    const entries: Entry[] = [];
    for (let i = 0; i < 990; i++) entries.push([`f:n${i}.txt`, fileRef(i)]);
    for (let i = 0; i < 12; i++) entries.push([`d:d${i}`, dirRef(i)]);
    const { tree, cid, count } = await storeOldTree(w.net, entries);
    const root = { cid, totalEntries: count, depth: await tree.getDepth() };
    const hidden = { files: new Map([["hidden.txt", fileRef(7)]]), dirs: new Map([["hidden", dirRef(7)]]) };
    const saved = oldFolderBytes(root, hidden, true);
    expect(hex(await w.net.crypto.hashBlake3(saved))).toBe(BETA55_SAVE);
    // Right behind the word `sharding`: this is all that says who saved last (R2-1).
    expect(hex(saved.slice(20, 23))).toBe("a36474");
    expect(hex(oldFolderBytes(root).slice(20, 23))).toBe("b90003");
  });

  test("a deeper tree with additions and deletions: same listing and same uploads in the same order", async () => {
    const w = await boot();
    w.net.uploads.length = 0;
    const tree = new OldHAMT(w.net as any, { maxInlineEntries: 8 });
    for (let i = 0; i < 400; i++) await tree.insert(`f:n${i}.txt`, fileRef(i));
    for (let i = 0; i < 20; i++) await tree.insert(`d:d${i}`, dirRef(i));
    for (let i = 0; i < 40; i++) await tree.delete(`f:n${i * 3}.txt`);
    expect(hex(await w.net.crypto.hashBlake3(tree.serialise()))).toBe(BETA57.tree);
    expect(hex(await w.net.crypto.hashBlake3(new TextEncoder().encode(w.net.uploads.join())))).toBe(BETA57.treeUploads);
  });
});
