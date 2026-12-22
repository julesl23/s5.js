/**
 * The basics of the tree behind large folders. Taken over from `test/mocked/hamt/` (which the
 * default run never executed); what described the internals of the old form is gone, and results
 * are read from the stored bytes.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { HAMT } from "../../../src/fs/hamt/hamt.js";
import { decodeS5 } from "../../../src/fs/dirv1/cbor-config.js";
import { PortalNet } from "../helpers/portal-net.js";
import { dirRef, fileRef } from "../helpers/old-folder.js";

let net: PortalNet;
let t: HAMT;
beforeEach(() => {
  net = new PortalNet();
  t = new HAMT(net as any, { maxInlineEntries: 8 });
});
const reload = async () => {
  await t.commit();
  return HAMT.deserialise(t.serialise(), net as any);
};

describe("HAMT basics", () => {
  test("an empty tree: nothing listed, nothing found, can be stored and loaded", async () => {
    const back = await reload();
    expect(back.count).toBe(0);
    expect(await back.get("f:a")).toBeUndefined();
    expect(await back.delete("f:a")).toBe(false);
    for await (const e of back.entries()) throw new Error(`unexpected ${e}`);
  });

  test("files and folders are found by their exact key; a file and a folder may share a name", async () => {
    await t.insert("f:same", fileRef(1));
    await t.insert("d:same", dirRef(2));
    await t.insert("f:grüße 🌍.txt", fileRef(3));
    const back = await reload();
    expect(await back.get("f:same")).toEqual(fileRef(1));
    expect(await back.get("d:same")).toEqual(dirRef(2));
    expect(await back.get("f:grüße 🌍.txt")).toEqual(fileRef(3));
    expect(await back.get("same")).toBeUndefined();
    expect(await back.get("f:other")).toBeUndefined();
    expect(back.count).toBe(3);
  });

  test("a slot keeps its entries up to the limit and becomes a node of its own above it", async () => {
    for (let i = 0; i < 300; i++) await t.insert(`f:n${i}`, fileRef(i));
    await t.commit();
    const check = async (node: Map<string, any>, depth: number): Promise<number> => {
      expect(node.get("depth")).toBe(depth);
      let count = 0;
      for (const child of node.get("children")) {
        if (child.get("type") === "leaf") {
          expect(child.get("entries").length).toBeLessThanOrEqual(8);
          count += child.get("entries").length;
        } else {
          const below = await check(decodeS5(await net.downloadBlobAsBytes(child.get("cid").slice())), depth + 1);
          expect(below).toBeGreaterThan(8);
          count += below;
        }
      }
      expect(node.get("count")).toBe(count);
      return count;
    };
    expect(await check(decodeS5(t.serialise()).get("root"), 0)).toBe(300);
    expect(net.uploads.length).toBeGreaterThan(0);
  });

  test("nodes are loaded when they are needed, each of them once", async () => {
    for (let i = 0; i < 300; i++) await t.insert(`f:n${i}`, fileRef(i));
    const back = await reload();
    net.downloads.length = 0;
    await back.get("f:n1");
    expect(net.downloads.length).toBeLessThanOrEqual(2);
    for (let i = 0; i < 300; i++) expect(await back.get(`f:n${i}`)).toBeDefined();
    for await (const _ of back.entries()) void _;
    expect(new Set(net.downloads).size).toBe(net.downloads.length);
  });
});
