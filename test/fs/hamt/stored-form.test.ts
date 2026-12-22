/**
 * Phase 2: how a large folder is stored.
 *
 * An entry in a large folder has the same bytes as the same entry in a small one, because the same
 * function writes it. The first element of the folder blob tells releases up to beta.57, which
 * would destroy what they do not know, to keep their hands off.
 */
import { beforeEach, describe, expect, test } from "vitest";
import * as root from "../../../src/index.js";
import * as core from "../../../src/exports/core.js";
import * as advanced from "../../../src/exports/advanced.js";
import { DirV1Serialiser } from "../../../src/fs/dirv1/serialisation.js";
import { decodeS5, encodeS5 } from "../../../src/fs/dirv1/cbor-config.js";
import type { DirRef, FileRef } from "../../../src/fs/dirv1/types.js";
import { HAMT } from "../../../src/fs/hamt/hamt.js";
import { FolderEntries } from "../../../src/fs/large-folder.js";
import { BatchOperations } from "../../../src/fs/utils/batch.js";
import { FS5Advanced } from "../../../src/fs/fs5-advanced.js";
import { ABSENT_WORDS, PortalNet, World, blobOf, boot, bytesOf, errorOf, hex, listAll, publish, textOf } from "../helpers/portal-net.js";
import { contentRef, dirRef, fileRef, makeLarge, writeOldFolder } from "../helpers/old-folder.js";
import { writeNewFolder } from "../helpers/new-folder.js";
import { blake3 } from "@noble/hashes/blake3";
// @ts-expect-error plain JavaScript on purpose, see the file
import { SMALL_FOLDERS } from "../helpers/small-folder-cases.js";

const everyFile: Map<string, FileRef> = SMALL_FOLDERS.everyField.files;
const everyDir: Map<string, DirRef> = SMALL_FOLDERS.everyField.dirs;
const store = async (t: any): Promise<Uint8Array> => {
  await t.commit?.();
  return t.serialise();
};

describe("Phase 2: entries", () => {
  test("T2.1 every field of a file and of a folder comes back", async () => {
    const net = new PortalNet();
    const t = new HAMT(net as any);
    for (const [n, r] of everyFile) await t.insert(`f:${n}`, r);
    for (const [n, r] of everyDir) await t.insert(`d:${n}`, r);
    const back = await HAMT.deserialise(await store(t), net as any);
    const small = DirV1Serialiser.deserialise(DirV1Serialiser.serialise(SMALL_FOLDERS.everyField));
    for (const n of everyFile.keys()) expect(await back.get(`f:${n}`)).toEqual(small.files.get(n));
    for (const n of everyDir.keys()) expect(await back.get(`d:${n}`)).toEqual(small.dirs.get(n));
  });

  test("T2.2 an entry has the same bytes in a leaf as in a small folder", async () => {
    const net = new PortalNet();
    for (const [key, ref] of [
      ...[...everyFile].map(([n, r]) => [`f:${n}`, r] as const),
      ...[...everyDir].map(([n, r]) => [`d:${n}`, r] as const),
    ]) {
      const name = key.slice(2);
      const one = { magic: "S5.pro", header: {}, dirs: new Map(), files: new Map() } as any;
      (key.startsWith("f:") ? one.files : one.dirs).set(name, ref);
      const small = hex(DirV1Serialiser.serialise(one));
      const nameBytes = hex(encodeS5(name));
      const entry = small.slice(small.indexOf(nameBytes) + nameBytes.length, key.startsWith("d:") ? -2 : undefined);
      const t = new HAMT(net as any);
      await t.insert(key, ref);
      expect(hex(await store(t))).toContain(hex(encodeS5(key)) + entry);
    }
  });
});

/**
 * FROZEN. Folders with these bytes exist once this release is out. If a change turns this test red,
 * it needs a new first element or tree version, not new bytes here. Read by hand when they were
 * written down (CBOR; 3 hash, 4 size, 6 media type, 7 time; 2 link, 7 time).
 */
describe("Phase 2: golden bytes of the new form", () => {
  const LISTING =
    "a36776657273696f6e0266636f6e666967a36c626974735065724c6576656c056c6861736846756e6374696f6e00706d6178496e6c696e65456e74726965730164726f6f74a4666269746d61701a8c000022686368696c6472656e85" +
    "a26474797065646c65616667656e7472696573818265643a737562a2025821ed0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a071a6553f109" +
    "a26474797065646c65616667656e7472696573818264663a6e34a403582004040404040404040404040404040404040404040404040404040404040404040405066a746578742f706c61696e071a6553f104" +
    "a26474797065646e6f64656363696458211e141889fd326fc653a2118909ba1b634cd2f71490b6e45d2e6c30bb30887a4682" +
    "a26474797065646c65616667656e7472696573818264663a6e32a403582002020202020202020202020202020202020202020202020202020202020202020403066a746578742f706c61696e071a6553f102" +
    "a26474797065646c65616667656e7472696573818264663a6e33a403582003030303030303030303030303030303030303030303030303030303030303030404066a746578742f706c61696e071a6553f103" +
    "65636f756e740665646570746800";
  const NODE =
    "a4666269746d61701a40000020686368696c6472656e82" +
    "a26474797065646c65616667656e7472696573818264663a6e30a403582000000000000000000000000000000000000000000000000000000000000000000401066a746578742f706c61696e071a6553f100" +
    "a26474797065646c65616667656e7472696573818264663a6e31a403582001010101010101010101010101010101010101010101010101010101010101010402066a746578742f706c61696e071a6553f101" +
    "65636f756e740265646570746801";
  const six = [...[0, 1, 2, 3, 4].map((i) => [`f:n${i}`, fileRef(i)] as [string, FileRef]), ["d:sub", dirRef(9)] as [string, DirRef]];

  test("T2.3 the listing and a node below it: written like this, and read back", async () => {
    const net = new PortalNet();
    const t = await HAMT.fromEntries(net as any, six, { maxInlineEntries: 1 });
    await t.commit();
    expect(hex(t.serialise())).toBe(LISTING);
    expect(net.uploads.map((d) => hex(net.blobs.get(d)!))).toEqual([NODE]);

    const back = await HAMT.deserialise(Uint8Array.from(Buffer.from(LISTING, "hex")), net as any);
    for (const [key, ref] of six) expect(await back.get(key)).toEqual(ref);
    expect(back.count).toBe(6);
  });

  test("T2.3b the folder blob of 1,000 fixed entries; its listing is pinned by its address", async () => {
    const net = new PortalNet();
    const dir: any = {
      magic: "S5.pro",
      header: {},
      dirs: new Map([["sub", dirRef(9)]]),
      files: new Map(Array.from({ length: 999 }, (_, i) => [`n${i}`, fileRef(i)])),
    };
    const entries = await FolderEntries.open(dir, net as any);
    await entries.store();
    expect(hex(DirV1Serialiser.serialise(dir))).toBe(
      "5f5d846c53352e70726f2f68616d7432a1687368617264696e67b9000364747970656468616d7466636f6e666967b900036c626974735065724c6576656c05706d6178496e6c696e65456e747269657318646c6861736846756e6374696f6e00" +
        "64726f6f74b900046363696458211e65bbe2a385b1d03aa68934c9608f48a3247c6305aad44ac18447d406d10df9646c746f74616c456e74726965731903e8656465707468006966696c65436f756e741903e7a0a0"
    );
  });
});

describe("Phase 2: the folder blob", () => {
  let w: World;
  beforeEach(async () => {
    w = await boot();
  });

  test("T2.6 a large folder is marked in the first element, still with four elements; small folders are not", async () => {
    await makeLarge(w, "home/big");
    const d = decodeS5((await bytesOf(w, "home/big")).slice(2));
    expect(d.length).toBe(4);
    expect(d[0]).toBe("S5.pro/hamt2");
    const sharding = d[1].get("sharding");
    expect([...sharding.keys()]).toEqual(["type", "config", "root"]);
    expect([...sharding.get("root").keys()]).toEqual(["cid", "totalEntries", "depth", "fileCount"]);
    expect(sharding.get("root").get("totalEntries")).toBe(1000);
    expect(sharding.get("root").get("fileCount")).toBe(1000);
    expect(sharding.get("root").get("cid")[0]).toBe(0x1e);
    expect(sharding.get("config").get("maxInlineEntries")).toBe(100);
    expect(d[2].size + d[3].size).toBe(0);
    const listing = decodeS5(w.net.blobs.get(hex(sharding.get("root").get("cid").slice(1)))!);
    expect(listing.get("version")).toBe(2);
    expect(decodeS5((await bytesOf(w, "home")).slice(2))[0]).toBe("S5.pro");
  });

  test("the address FS5Advanced reports for a large folder is the one it is stored under", async () => {
    await makeLarge(w, "home/big");
    expect(hex(await new FS5Advanced(w.cold()).pathToCID("home/big"))).toBe(await blobOf(w, "home/big"));
  });

  /** Change the listing of entries (or one entry in it) and point the folder at the result. */
  const inListing = (change: (listing: any) => void) => async (d: any) => {
    const r = d[1].get("sharding").get("root");
    const listing = decodeS5(w.net.blobs.get(hex(r.get("cid").slice(1)))!);
    change(listing);
    r.set("cid", (await w.net.uploadBlob(new Blob([encodeS5(listing) as BlobPart]))).hash);
    return d;
  };
  const inEntry = (key: string, change: (entry: any) => void) => inListing((l) => {
    for (const c of l.get("root").get("children")) for (const e of c.get("entries") ?? []) if (e[0] === key) return change(e);
    throw new Error("no such entry");
  });
  const firstChild = (l: any) => l.get("root").get("children")[0];

  for (const [what, change] of Object.entries({
    "a first element from the future": async (d: any) => { d[0] = "S5.pro/hamt3"; return d; },
    "a counter that contradicts the tree": async (d: any) => { d[1].get("sharding").get("root").set("totalEntries", 999); return d; },
    "a further header field whose key is not a text": async (d: any) => { d[1].set(5, "x"); return d; },
    "entries next to the tree": async (d: any) => { d[3].set("x", new Map<number, any>([[3, new Uint8Array(32)], [4, 1]])); return d; },
    "a tree version from the future": inListing((l) => l.set("version", 3)),
    // R2-3: what this release does not know it would drop with its next save, as beta.57 dropped the keys.
    "five elements and a first one from the future": async (d: any) => { d[0] = "S5.pro/hamt3"; d.push(1); return d; },
    "five elements": async (d: any) => { d.push(1); return d; },
    "an unknown field in the header's sharding": async (d: any) => { d[1].get("sharding").set("future", 1); return d; },
    "an unknown field in sharding.config": async (d: any) => { d[1].get("sharding").get("config").set("future", 1); return d; },
    "an unknown field in sharding.root": async (d: any) => { d[1].get("sharding").get("root").set("future", 1); return d; },
    "an unknown kind of sharding": async (d: any) => { d[1].get("sharding").set("type", "btree"); return d; },
    "something next to the tree that is no entry": async (d: any) => { d[2].set("x", 1); return d; },
    "an unknown field in the listing": inListing((l) => l.set("future", 1)),
    "an unknown field in the listing's config": inListing((l) => l.get("config").set("future", 1)),
    "an unknown field in the root node": inListing((l) => l.get("root").set("future", 1)),
    "an unknown field in a slot": inListing((l) => firstChild(l).set("future", 1)),
    "an unknown kind of slot that looks like a leaf": inListing((l) => firstChild(l).set("type", "bucket")),
    "an unknown kind of slot": inListing((l) => { firstChild(l).set("type", "bucket"); firstChild(l).delete("entries"); }),
    "an unknown field in a file's entry": inEntry("f:last.txt", (e) => e[1].set(24, "future")),
    "an unknown field in a subfolder's entry": inEntry("d:sub", (e) => e[1].set(22, new Map())),
    "an unknown field in an earlier version of a file": inEntry("f:last.txt", (e) => e[1].set(23, new Map<number, any>([[3, new Uint8Array(32)], [4, 1], [24, 1]]))),
    "a location of an unknown kind": inEntry("f:last.txt", (e) => e[1].set(9, [[99, "x"]])),
    "a location with more to it": inEntry("f:last.txt", (e) => e[1].set(9, [[1, "https://example.com", "more"]])),
    "a subfolder link of an unknown kind": inEntry("d:sub", (e) => { const l = new Uint8Array(e[1].get(2)); l[0] = 0x55; e[1].set(2, l); }),
    "an entry with more to it": inEntry("f:last.txt", (e) => e.push("more")),
  })) {
    test(`T2.5 / T2.7 ${what}: every call refuses with S5FolderFormatError and writes nothing`, async () => {
      await makeLarge(w, "home/big", () => w.fs.put("home/big/sub/x.txt", "x"));
      const d = await change(decodeS5((await bytesOf(w, "home/big")).slice(2)));
      await publish(w, "home/big", new Uint8Array([0x5f, 0x5d, ...encodeS5(d)]));
      const before = new Map(w.net.registry);
      const c = () => w.cold();
      const calls: Record<string, () => Promise<unknown>> = {
        get: () => c().get("home/big/last.txt"),
        "get below": () => c().get("home/big/sub/x.txt"),
        list: () => listAll(c(), "home/big"),
        getMetadata: () => c().getMetadata("home/big/last.txt"),
        put: () => c().put("home/big/new.txt", "x"),
        "put below": () => c().put("home/big/sub/new.txt", "x"),
        delete: () => c().delete("home/big/last.txt"),
        "delete the folder": () => c().delete("home/big"),
        createDirectory: () => c().createDirectory("home/big", "new"),
        createFile: () => c().createFile("home/big", "new", { ts: 1, data: "x" }),
      };
      for (const [name, call] of Object.entries(calls)) {
        const err = await errorOf(call()).catch((e) => { throw new Error(`${name}: ${e.message}`); });
        expect(err.code, name).toBe("S5_FOLDER_FORMAT");
        expect(err.retryable, name).toBe(false);
        expect(err.path, name).toBe("home/big");
        expect((root as any).isS5FolderFormatError(err)).toBe(true);
        expect(textOf(err), name).not.toMatch(ABSENT_WORDS);
        expect(textOf(err), name).not.toMatch(/write:|fs5:/);
      }
      // repairDirectory must never replace such a folder.
      await c().repairDirectory("home/big").catch((e) => expect(e.code).toBe("S5_FOLDER_FORMAT"));
      expect(new Map(w.net.registry)).toEqual(before);
    });
  }

  test("R2-3 an unknown field in a node further down: refused where that node is needed, and by every save that would rewrite it", async () => {
    await w.fs.createDirectory("home", "big");
    const refs: Array<[string, FileRef]> = Array.from({ length: 60 }, (_, i) => [`f:n${i}`, fileRef(i)]);
    await writeNewFolder(w, "home/big", refs, 2);
    const d = decodeS5((await bytesOf(w, "home/big")).slice(2));
    await publish(w, "home/big", new Uint8Array([0x5f, 0x5d, ...encodeS5(await inListing((l) => {
      for (const c of l.get("root").get("children")) {
        if (c.get("type") !== "node") continue;
        const node = decodeS5(w.net.blobs.get(hex(c.get("cid").slice(1)))!);
        node.set("future", 1);
        const bytes = encodeS5(node);
        const digest = blake3(bytes);
        w.net.blobs.set(hex(digest), bytes);
        c.set("cid", new Uint8Array([0x1e, ...digest]));
      }
    })(d))]));
    const before = new Map(w.net.registry);
    let refused = 0;
    for (let i = 0; i < 60; i++) {
      const r = await w.cold().getMetadata(`home/big/n${i}`).catch((e) => e);
      if (r?.type === "file") continue;
      expect(r).toMatchObject({ code: "S5_FOLDER_FORMAT", path: "home/big" });
      expect(await errorOf(w.cold().delete(`home/big/n${i}`))).toMatchObject({ code: "S5_FOLDER_FORMAT" });
      refused++;
    }
    expect(refused).toBeGreaterThan(20);
    expect(await errorOf(listAll(w.cold(), "home/big"))).toMatchObject({ code: "S5_FOLDER_FORMAT" });
    expect(new Map(w.net.registry)).toEqual(before);
  });

  test("R2-3 (guard) a further field in the folder's header is not refused, because a save keeps it", async () => {
    await makeLarge(w, "home/big");
    const d = decodeS5((await bytesOf(w, "home/big")).slice(2));
    d[1].set("future", "kept");
    await publish(w, "home/big", new Uint8Array([0x5f, 0x5d, ...encodeS5(d)]));
    await w.cold().put("home/big/new.txt", "x");
    expect(decodeS5((await bytesOf(w, "home/big")).slice(2))[1].get("future")).toBe("kept");
    expect(await w.cold().get("home/big/last.txt")).toBe("last");
  });

  test("T2.9 creating or copying over a folder in an unknown form: the same error, never 'retry', never 'copied'", async () => {
    await w.fs.createDirectory("home", "big");
    const d = decodeS5((await bytesOf(w, "home/big")).slice(2));
    d[0] = "S5.pro/hamt3";
    await publish(w, "home/big", new Uint8Array([0x5f, 0x5d, ...encodeS5(d)]));
    await w.fs.put("home/src/a.txt", "a");
    const copy = await errorOf(new BatchOperations(w.cold()).copyDirectory("home/src", "home/big", { onError: "continue" }));
    expect(copy.code).toBe("S5_FOLDER_FORMAT");
    const found = await errorOf(new FS5Advanced(w.cold()).cidToPath(new Uint8Array(32).fill(1)));
    expect(found.code).toBe("S5_FOLDER_FORMAT");

    // The link in the parent is lost, the folder is still there.
    const parent = decodeS5((await bytesOf(w, "home")).slice(2));
    parent[2].delete("big");
    await publish(w, "home", new Uint8Array([0x5f, 0x5d, ...encodeS5(parent)]));
    const before = await blobOf(w, "home/big");
    for (const call of [() => w.cold().createDirectory("home", "big"), () => w.cold().put("home/big/x.txt", "x")]) {
      expect(await errorOf(call())).toMatchObject({ code: "S5_FOLDER_FORMAT", retryable: false });
    }
    expect(await blobOf(w, "home/big")).toBe(before);
  });

  test("an entry without the address of its subfolder is never stored", async () => {
    const t = new HAMT(w.net as any);
    await t.insert("d:sub", { link: { type: "mutable_registry_ed25519" } });
    expect(() => t.serialise()).toThrow(/public key/);
  });

  test("R2-3 an entry that is neither a file nor a folder is neither read nor stored", async () => {
    const t = await HAMT.fromEntries(w.net as any, [["x:later", dirRef(1)]]);
    expect(() => t.serialise()).toThrow(/unexpected structure/);
  });

  test("bytes that are no folder at all keep the existing message", () => {
    const bytes = new Uint8Array([0x5f, 0x5d, ...encodeS5(["Other", new Map(), new Map(), new Map()])]);
    expect(() => DirV1Serialiser.deserialise(bytes)).toThrow("Invalid DirV1 magic string");
  });
});

test("T2.8 the new errors and their guards are exported from all three entry points", () => {
  for (const entry of [root, core, advanced] as any[]) {
    for (const n of ["S5FileKeyLostError", "isS5FileKeyLostError", "S5FolderFormatError", "isS5FolderFormatError", "S5InvalidPathError", "isS5InvalidPathError"]) {
      expect(entry[n], n).toBeTypeOf("function");
    }
  }
});
