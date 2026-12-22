/**
 * Phase 4: large folders written by beta.57 and earlier ("old form"). Those releases kept only hash
 * and size of a file, dropped the address of a subfolder, and lost saves from about 30,000 entries.
 *
 * What is gone stays gone, but the app is told so; everything else is read, and the next save
 * writes the whole folder in the new form. The folders here are written by the helper that
 * old-form-helper.test.ts proves to be byte for byte like the published package.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { decodeS5 } from "../../src/fs/dirv1/cbor-config.js";
import { isS5DirectoryLoadError } from "../../src/fs/errors.js";
import type { FileRef } from "../../src/fs/dirv1/types.js";
import { BatchOperations } from "../../src/fs/utils/batch.js";
import { DirectoryWalker } from "../../src/fs/utils/walker.js";
import { OldHAMT } from "./helpers/hamt-beta57.js";
import { ABSENT_WORDS, World, boot, bytesOf, errorOf, hex, keyOf, listAll, namesOf, publish, textOf } from "./helpers/portal-net.js";
import { Entry, contentRef, fileRef, oldFolderBytes, saveLikeBeta55, saveLikeBeta57, splitLikeBeta57, writeOldFolder } from "./helpers/old-folder.js";

const ENCRYPT = { encryption: { algorithm: "xchacha20-poly1305" as const } };
const text = (b: any) => (b instanceof Uint8Array ? new TextDecoder().decode(b) : b);

let w: World;
beforeEach(async () => {
  w = await boot();
  await w.fs.createDirectory("home", "big");
});

const mark = async (path = "home/big") => decodeS5((await bytesOf(w, path)).slice(2))[0];
const entryOf = async (path: string): Promise<FileRef> => {
  const at = path.lastIndexOf("/");
  const dir = await (w.cold() as any)._loadDirectory(path.slice(0, at));
  return (w.cold() as any)._getFileFromDirectory(dir, path.slice(at + 1));
};

describe("Phase 4: reading", () => {
  test("T4.3 plain files are returned as always; what was lost is marked and guessed from the name, never stored as known", async () => {
    await w.fs.put("home/big/a.txt", "plain text");
    await w.fs.put("home/big/b.png", new Uint8Array([9, 8, 7]));
    await w.fs.put("home/big/empty.txt", "");
    await w.fs.createDirectory("home/big", "sub");
    await splitLikeBeta57(w, "home/big");

    const c = w.cold();
    expect(await c.get("home/big/a.txt")).toBe("plain text");
    expect(await c.get("home/big/b.png")).toEqual(new Uint8Array([9, 8, 7]));
    expect(text(await c.get("home/big/empty.txt"))).toBe("");
    const list = Object.fromEntries((await listAll(c, "home/big")).map((e) => [e.name, e]));
    expect(list["a.txt"]).toMatchObject({ type: "file", size: 10, mediaType: "text/plain", detailsLost: true });
    expect(list["b.png"]).toMatchObject({ mediaType: "image/png", detailsLost: true });
    expect(list["sub"]).toMatchObject({ type: "directory", detailsLost: true });
    expect(list["a.txt"].timestamp).toBeUndefined();
    expect(await c.getMetadata("home/big/b.png")).toMatchObject({ mediaType: "image/png", size: 3, detailsLost: true });
    expect(await c.getMetadata("home/big")).toMatchObject({ fileCount: 3, directoryCount: 1 });

    // Converted, the guess is still not stored, and a new save is complete again.
    await w.cold().put("home/big/new.txt", "new");
    expect((await entryOf("home/big/b.png")).media_type).toBeUndefined();
    const after = Object.fromEntries((await listAll(w.cold(), "home/big")).map((e) => [e.name, e]));
    expect(after["b.png"]).toMatchObject({ mediaType: "image/png", detailsLost: true });
    expect(after["new.txt"]).not.toHaveProperty("detailsLost");
    expect(after["new.txt"].timestamp).toBeTypeOf("number");
  });

  test("T4.2 (guard) reading writes nothing", async () => {
    await w.fs.put("home/big/a.txt", "a");
    await w.fs.put("home/big/sub/x.txt", "x");
    await splitLikeBeta57(w, "home/big");
    const [sets, uploads] = [w.net.sets.length, w.net.uploads.length];
    const c = w.cold();
    await c.get("home/big/a.txt");
    await listAll(c, "home/big");
    await c.getMetadata("home/big");
    await c.getMetadata("home/big/a.txt");
    await c.get("home/big/sub/x.txt").catch(() => {});
    await new DirectoryWalker(c, "home/big").walk().next();
    await c.repairDirectory("home/big");
    await c.delete("home/big/not-there");
    expect([w.net.sets.length, w.net.uploads.length]).toEqual([sets, uploads]);
    expect(await mark()).toBe("S5.pro");
  });

  test("T4.4 a file whose key was lost: a clear error instead of scrambled bytes; the app's own copy of the key still works", async () => {
    const key = new Uint8Array(32).fill(9);
    await w.fs.put("home/big/secret.txt", "the secret text", { encryption: { algorithm: "xchacha20-poly1305", key } });
    await splitLikeBeta57(w, "home/big");
    const check = async () => {
      const err = await errorOf(w.cold().get("home/big/secret.txt"));
      expect(err).toMatchObject({ code: "S5_FILE_KEY_LOST", retryable: false, path: "home/big/secret.txt", size: 15 });
      expect(err.cid).toBeTypeOf("string");
      expect(textOf(err)).not.toMatch(ABSENT_WORDS);
      expect(text(await w.cold().downloadAndDecryptBlob(err.hash, key, err.size))).toBe("the secret text");
    };
    await check();
    await w.cold().put("home/big/other.txt", "x"); // converted: still an error, still recoverable
    await check();
    // It is listed like any other file, and a copy counts it as failed instead of copying garbage.
    expect(await namesOf(w.cold(), "home/big")).toContain("secret.txt");
    const copy = await new BatchOperations(w.cold()).copyDirectory("home/big", "home/copy", { onError: "continue" });
    expect(copy).toMatchObject({ success: 1, failed: 1 });
    expect((copy.errors[0].error as any).code).toBe("S5_FILE_KEY_LOST");
    // Saved again, everything is normal.
    await w.cold().put("home/big/secret.txt", "the secret text", ENCRYPT);
    expect(await w.cold().get("home/big/secret.txt")).toBe("the secret text");
    expect((await listAll(w.cold(), "home/big")).find((e) => e.name === "secret.txt")).not.toHaveProperty("detailsLost");
  });

  test("T4.5 plain or encrypted is told apart for every size; an entry with a time is never judged", async () => {
    const sizes = [0, 1, 15, 262143, 262144, 262145, 600000];
    for (const n of sizes) {
      await w.fs.put(`home/big/plain-${n}.bin`, new Uint8Array(n).fill(7));
      await w.fs.put(`home/big/secret-${n}.bin`, new Uint8Array(n).fill(7), ENCRYPT);
    }
    // A plain file exactly as long as an encrypted one of 15 bytes would be.
    await w.fs.put("home/big/plain-31.bin", new Uint8Array(31).fill(7));
    // A healthy entry whose stored content happens to be 16 bytes longer than its size says.
    const odd = await contentRef(w, "x".repeat(31), { size: 15 });
    await splitLikeBeta57(w, "home/big");
    await w.cold().put("home/big/converts.txt", "x");
    const uri = await (w.fs as any)._preprocessLocalPath("home/big");
    await w.cold().createDirectory("home", "small");
    const small = await (w.fs as any)._preprocessLocalPath("home/small");
    (await (w.cold() as any).runTransactionOnDirectory(small, async (d: any) => (d.files.set("odd.txt", odd), d))).unwrap();
    expect(uri).toBeTypeOf("string");

    for (const n of [...sizes, 31]) expect((await w.cold().get(`home/big/plain-${n}.bin`)).length).toBe(n);
    for (const n of sizes.slice(1)) {
      expect((await errorOf(w.cold().get(`home/big/secret-${n}.bin`))).code).toBe("S5_FILE_KEY_LOST");
    }
    expect((await w.cold().get("home/big/secret-0.bin")).length).toBe(0); // nothing was encrypted
    expect((await w.cold().get("home/small/odd.txt")).length).toBe(31);
  });

  test("T4.6 subfolders of an old folder: usable by their owner at once; the next save stores their address again", async () => {
    await w.fs.put("home/big/sub/x.txt", "x");
    await w.fs.put("home/big/sub/deeper/y.txt", "y");
    await splitLikeBeta57(w, "home/big");
    expect(await w.cold().get("home/big/sub/x.txt")).toBe("x");
    expect(await w.cold().get("home/big/sub/deeper/y.txt")).toBe("y");
    expect(await namesOf(w.cold(), "home/big/sub")).toEqual(["deeper", "x.txt"]);
    await w.cold().put("home/big/sub/z.txt", "z");
    expect(await w.cold().get("home/big/sub/z.txt")).toBe("z");
    expect(await mark()).toBe("S5.pro"); // saving BELOW it does not convert it
    expect(await w.cold().delete("home/big/sub")).toBe(false);

    await w.cold().put("home/big/other.txt", "x");
    const dir = await (w.cold() as any)._loadDirectory("home/big");
    const ref = await (w.cold() as any)._getDirectoryFromDirectory(dir, "sub");
    expect("ed" + hex(ref.link.publicKey)).toBe(await keyOf(w.fs, "home/big/sub"));
    expect(await w.cold().get("home/big/sub/deeper/y.txt")).toBe("y");
  });

  test("T4.7 a public reader: a lost address is an error, not 'nothing there'; after the owner's next save it works", async () => {
    await w.fs.put("home/big/plain.txt", "plain");
    await w.fs.put("home/big/secret.txt", "the secret text", ENCRYPT);
    await w.fs.put("home/big/sub/x.txt", "x");
    await splitLikeBeta57(w, "home/big");
    const key = await w.cold().getPublicDirectoryKey("home/big");
    const read = (p: string) => w.cold().readFromPublicDirectory(key, p);
    expect(text(await read("plain.txt"))).toBe("plain");
    expect(await read("secret.txt")).toBeUndefined();
    for (const call of [() => read("sub/x.txt"), () => w.cold().getPublicDirectoryKeyFrom(key, "sub"), () => w.cold().getPublicDirectoryKeyFrom(key, "sub/deeper")]) {
      const err = await errorOf(call());
      expect(isS5DirectoryLoadError(err)).toBe(true);
      expect(err).toMatchObject({ reason: "link-lost", retryable: false });
      expect(textOf(err)).not.toMatch(ABSENT_WORDS);
    }
    expect(await read("nowhere/x.txt")).toBeUndefined();
    await w.cold().put("home/big/other.txt", "x");
    expect(text(await read("sub/x.txt"))).toBe("x");
    expect(await read("secret.txt")).toBeUndefined();
  });
});

describe("Phase 4: converting", () => {
  /** A small-scale old tree of several levels, with every fault: frozen nodes and misplaced entries. */
  async function faultyTree(n = 600, limit = 16) {
    const ref = await contentRef(w, "planted");
    await writeOldFolder(w, "home/big", Array.from({ length: n }, (_, i): Entry => [`f:n${i}.txt`, ref]), { limit });
  }

  test("T4.1 / T4.9 everything listed is found by name; the first save rewrites all of it, once; the next ones are small", async () => {
    await faultyTree();
    const names = await namesOf(w.cold(), "home/big");
    expect(names.length).toBeGreaterThan(300);
    const c = w.cold();
    for (const n of names) expect(await c.getMetadata(`home/big/${n}`), n).toBeDefined();

    const sets = w.net.sets.length;
    await w.cold().put("home/big/new.txt", "new");
    expect(w.net.sets.length).toBe(sets + 1);
    expect(await mark()).toBe("S5.pro/hamt2");
    expect(await namesOf(w.cold(), "home/big")).toEqual([...names, "new.txt"].sort());

    const uploads = w.net.uploads.length;
    await w.cold().put("home/big/second.txt", "second");
    expect(w.net.uploads.length - uploads).toBeLessThanOrEqual(4); // content, node(s), listing, folder
    expect(await namesOf(w.cold(), "home/big")).toEqual([...names, "new.txt", "second.txt"].sort());
  });

  for (const [what, save] of Object.entries({
    put: () => w.cold().put("home/big/new.txt", "x"),
    delete: () => w.cold().delete("home/big/a.txt"),
    createDirectory: () => w.cold().createDirectory("home/big", "new"),
    createFile: () => w.cold().createFile("home/big", "new.txt", { ts: 1, data: "x" }),
  })) {
    test(`T4.9 ${what} converts`, async () => {
      await w.fs.put("home/big/a.txt", "a");
      await w.fs.put("home/big/b.txt", "b");
      await splitLikeBeta57(w, "home/big");
      await save();
      expect(await mark()).toBe("S5.pro/hamt2");
      expect(await w.cold().get("home/big/b.txt")).toBe("b");
    });
  }

  test("T4.10 a part of the old tree cannot be loaded: saving fails and writes nothing; what can be found by name is still read", async () => {
    await faultyTree();
    const c = w.cold();
    const root = (await c.getMetadata("home/big"))!.sharding.root;
    const listing = decodeS5(w.net.blobs.get(hex(root.cid.slice(1)))!);
    const nodes = listing.get("root").get("children").filter((x: any) => x.get("type") === "node");
    expect(nodes.length).toBeGreaterThan(1);
    w.net.missing.add(hex(nodes[0].get("cid").slice(1)));

    const sets = w.net.sets.length;
    for (const call of [() => w.cold().put("home/big/new.txt", "x"), () => w.cold().delete("home/big/n1.txt"), () => listAll(w.cold(), "home/big")]) {
      const err = await errorOf(call());
      expect(isS5DirectoryLoadError(err)).toBe(true);
      expect(err).toMatchObject({ retryable: true, path: "home/big" });
    }
    expect(w.net.sets.length).toBe(sets);
    expect(await mark()).toBe("S5.pro");

    // Reads by name: found, or the typed error. Never "not there" for something that may be there.
    let found = 0;
    let failed = 0;
    for (let i = 0; i < 100; i++) {
      const r = await w.cold().get(`home/big/n${i}.txt`).catch((e) => e);
      if (r === "planted") found++;
      else {
        expect(isS5DirectoryLoadError(r)).toBe(true);
        failed++;
      }
    }
    expect(found).toBeGreaterThan(50);
    expect(failed).toBeGreaterThan(0);
    // The same instance sees the rest as soon as it is back.
    const same = w.cold();
    await errorOf(listAll(same, "home/big"));
    w.net.missing.clear();
    expect((await listAll(same, "home/big")).length).toBeGreaterThan(300);
    await w.cold().put("home/big/new.txt", "x");
    expect(await mark()).toBe("S5.pro/hamt2");
  });

  test("T4.11 a folder in which saves may have been lost says so, also after the conversion; others do not", async () => {
    await faultyTree();
    expect((await w.cold().getMetadata("home/big"))!.savesMayBeLost).toBe(true);
    await w.cold().put("home/big/new.txt", "x");
    await w.cold().put("home/big/new2.txt", "x");
    expect((await w.cold().getMetadata("home/big"))!.savesMayBeLost).toBe(true);

    await w.fs.put("home/other/a.txt", "a");
    await splitLikeBeta57(w, "home/other");
    for (let i = 0; i < 5; i++) await saveLikeBeta57(w, "home/other", "f:a.txt", await contentRef(w, `v${i}`)); // replaced 5 times
    expect(await w.cold().getMetadata("home/other")).not.toHaveProperty("savesMayBeLost");
    await w.cold().put("home/other/b.txt", "b");
    expect(await w.cold().getMetadata("home/other")).not.toHaveProperty("savesMayBeLost");
  });

  test("T4.13 an old large folder without entries can be deleted", async () => {
    await w.fs.put("home/big/a.txt", "a");
    await splitLikeBeta57(w, "home/big");
    await saveLikeBeta57(w, "home/big", "f:a.txt", null);
    expect(await mark()).toBe("S5.pro");
    expect(await w.cold().delete("home/big")).toBe(true);
    expect(await namesOf(w.cold(), "home")).toEqual([]);
  });

  test("T5.2 another device puts the folder back into the old form: read, and converted again, nothing further lost", async () => {
    await w.fs.put("home/big/a.txt", "a");
    await w.fs.put("home/big/sub/x.txt", "x");
    await splitLikeBeta57(w, "home/big");
    const oldBytes = await bytesOf(w, "home/big");
    await w.cold().put("home/big/b.txt", "b");
    const { publish } = await import("./helpers/portal-net.js");
    await publish(w, "home/big", oldBytes);
    expect(await namesOf(w.cold(), "home/big")).toEqual(["a.txt", "sub"]);
    await w.cold().put("home/big/c.txt", "c");
    expect(await mark()).toBe("S5.pro/hamt2");
    expect(await namesOf(w.cold(), "home/big")).toEqual(["a.txt", "c.txt", "sub"]);
    expect(await w.cold().get("home/big/sub/x.txt")).toBe("x");
  });
});

describe("Phase 4: one name, two entries", () => {
  const hidden = async (files: Record<string, FileRef>, thenByBeta57?: () => Promise<void>) => {
    await saveLikeBeta55(w, "home/big", files);
    await thenByBeta57?.();
  };
  const thousand = async (own: Record<string, FileRef>) => {
    const ref = await contentRef(w, "planted");
    const entries = Object.entries(own).map(([n, r]): Entry => [`f:${n}`, r]);
    for (let i = 0; entries.length < 1000; i++) entries.push([`f:p${i}.txt`, ref]);
    await writeOldFolder(w, "home/big", entries);
  };
  /** An entry as `put` with encryption stores it. */
  const secretRef = async (content: string): Promise<FileRef> => {
    await w.fs.put("home/tmp/s.txt", content, ENCRYPT);
    return entryOf("home/tmp/s.txt");
  };

  test("T4.8 only beta.55 or earlier saved after the split: its files are the newer ones and keep the name", async () => {
    await thousand({ "config.json": await contentRef(w, "version 1"), "secret.txt": await secretRef("secret 1") });
    await hidden({
      "config.json": await contentRef(w, "version 2"),
      "secret.txt": await secretRef("secret 2"),
      "only-hidden.txt": await secretRef("hidden"),
    });
    const v1 = hex((await contentRef(w, "version 1")).hash).slice(0, 8);
    const check = async () => {
      const c = w.cold();
      expect(await c.get("home/big/config.json")).toBe("version 2");
      expect(await c.get("home/big/secret.txt")).toBe("secret 2");
      expect(await c.get("home/big/only-hidden.txt")).toBe("hidden");
      expect(await c.get(`home/big/config (recovered ${v1}).json`)).toBe("version 1");
      const names = await namesOf(c, "home/big");
      expect(names.filter((n) => n.includes("recovered")).length).toBe(2);
      return names;
    };
    const before = await check();
    await w.cold().put("home/big/p0.txt", "converts");
    expect(await mark()).toBe("S5.pro/hamt2");
    expect(await check()).toEqual(before);
    await w.cold().put("home/big/p1.txt", "again");
    expect(await check()).toEqual(before);
  });

  test("T4.8b beta.57 saved as well: nobody can tell which is newer; the one it showed keeps the name, both are kept", async () => {
    await thousand({ "config.json": await contentRef(w, "version 1") });
    await hidden({ "config.json": await contentRef(w, "version 2") }, async () =>
      saveLikeBeta57(w, "home/big", "f:config.json", await contentRef(w, "version 3"))
    );
    const v2 = hex((await contentRef(w, "version 2")).hash).slice(0, 8);
    expect(await w.cold().get("home/big/config.json")).toBe("version 3");
    expect(await w.cold().get(`home/big/config (recovered ${v2}).json`)).toBe("version 2");
    expect((await namesOf(w.cold(), "home/big")).length).toBe(1001);
  });

  // R2-1. Both counters say 1,000 here as well, although beta.57 has saved: it added and deleted equally often.
  for (const [what, own, steps] of [
    ["a new file, and another one deleted", {}, async (v2: FileRef) => {
      await saveLikeBeta57(w, "home/big", "f:state.json", v2);
      await saveLikeBeta57(w, "home/big", "f:p5.txt", null);
    }],
    ["the file itself deleted and saved again", { "state.json": "version 0" }, async (v2: FileRef) => {
      await saveLikeBeta57(w, "home/big", "f:state.json", null);
      await saveLikeBeta57(w, "home/big", "f:state.json", v2);
    }],
  ] as Array<[string, Record<string, string>, (v2: FileRef) => Promise<void>]>) {
    test(`T4.8c beta.55 saved, then beta.57 (${what}): the version beta.57 shows keeps the name, before and after the conversion`, async () => {
      const refs: Record<string, FileRef> = {};
      for (const [name, content] of Object.entries(own)) refs[name] = await contentRef(w, content);
      await thousand(refs);
      const v1 = await contentRef(w, "version 1, beta.55");
      await hidden({ "state.json": v1 }, async () => steps(await contentRef(w, "version 2, beta.57")));
      const root = decodeS5((await bytesOf(w, "home/big")).slice(2))[1].get("sharding").get("root");
      expect(root.get("totalEntries")).toBe(1000);
      const check = async () => {
        expect(await w.cold().get("home/big/state.json")).toBe("version 2, beta.57");
        expect(await w.cold().get(`home/big/state (recovered ${hex(v1.hash).slice(0, 8)}).json`)).toBe("version 1, beta.55");
      };
      await check();
      await w.cold().put("home/big/p0.txt", "converts");
      expect(await mark()).toBe("S5.pro/hamt2");
      await check();
    });
  }

  test("T4.8d beta.55 saved once more after beta.57: nobody can tell which is newer, and no version is lost", async () => {
    await thousand({});
    await hidden({ "a.txt": await contentRef(w, "one") }, async () => {
      await saveLikeBeta57(w, "home/big", "f:a.txt", await contentRef(w, "two"));
      await saveLikeBeta57(w, "home/big", "f:p5.txt", null);
    });
    await hidden({ "other.txt": await contentRef(w, "other") });
    for (const convert of [false, true]) {
      if (convert) await w.cold().put("home/big/p0.txt", "converts");
      const names = (await namesOf(w.cold(), "home/big")).filter((n) => n.startsWith("a"));
      const texts = await Promise.all(names.map((n) => w.cold().get(`home/big/${n}`)));
      expect(texts.sort()).toEqual(["one", "two"]);
      expect(await w.cold().get("home/big/other.txt")).toBe("other");
    }
  });

  test("T4.17 (R2-4c) the way to a file is missing and a hidden version is there: an error, never the hidden one as if it were certain", async () => {
    const entries: Entry[] = [];
    for (let i = 0; i < 300; i++) entries.push([`f:n${i}.txt`, await contentRef(w, "in the tree")]);
    const files = new Map<string, FileRef>();
    for (let i = 0; i < 300; i += 10) files.set(`n${i}.txt`, await contentRef(w, "hidden", { size: 6 }));
    await writeOldFolder(w, "home/big", entries, { limit: 8, totalEntries: 330, hidden: { files } });
    const whole = w.cold();
    const truth = new Map<string, string>();
    for (const name of files.keys()) truth.set(name, await whole.get(`home/big/${name}`));
    expect([...truth.values()].filter((t) => t === "in the tree").length).toBeGreaterThan(10);

    const root = (await whole.getMetadata("home/big"))!.sharding.root;
    const nodes = decodeS5(w.net.blobs.get(hex(root.cid.slice(1)))!).get("root").get("children").filter((x: any) => x.get("type") === "node");
    for (const n of nodes.slice(0, nodes.length / 2)) w.net.missing.add(hex(n.get("cid").slice(1)));
    let [found, failed] = [0, 0];
    for (const [name, content] of truth) {
      const r = await w.cold().get(`home/big/${name}`).catch((e) => e);
      if (isS5DirectoryLoadError(r)) failed++;
      else {
        expect(r, name).toBe(content);
        found++;
      }
    }
    expect(found).toBeGreaterThan(0);
    expect(failed).toBeGreaterThan(0);
  });

  test("T4.18 (R2-4f) the same content in the tree and hidden, and beta.57 saved since: its time and media type stay, also after the conversion", async () => {
    const ref = await contentRef(w, "same", { media_type: "application/x-mine", timestamp: 1700000123 });
    await thousand({ "doc.zzz": ref });
    await hidden({ "doc.zzz": ref }, async () => saveLikeBeta57(w, "home/big", "f:more.txt", await contentRef(w, "more")));
    for (const convert of [false, true]) {
      if (convert) await w.cold().put("home/big/p0.txt", "converts");
      const c = w.cold();
      const m = (await c.getMetadata("home/big/doc.zzz"))!;
      expect(m).toMatchObject({ mediaType: "application/x-mine" });
      expect(m).not.toHaveProperty("detailsLost");
      const listed = (await listAll(c, "home/big")).filter((e) => e.name.startsWith("doc"));
      expect(listed).toMatchObject([{ name: "doc.zzz", mediaType: "application/x-mine", timestamp: 1700000123000 }]);
    }
  });

  test("T4.12 the same content twice is one file, and the complete entry wins: a lost key comes back", async () => {
    const secret = await secretRef("the same secret");
    await thousand({ "secret.txt": secret });
    await hidden({ "secret.txt": secret });
    expect(await w.cold().get("home/big/secret.txt")).toBe("the same secret");
    expect((await namesOf(w.cold(), "home/big")).length).toBe(1000);
    await w.cold().put("home/big/p0.txt", "converts");
    expect(await w.cold().get("home/big/secret.txt")).toBe("the same secret");
  });

  test("T4.12b a name that is twice in the tree itself (beta.57 without WebAssembly): both are kept", async () => {
    // Split slots by hand: the second entry sits where its hash does not lead.
    const { OldHAMT } = await import("./helpers/hamt-beta57.js");
    const { oldFolderBytes } = await import("./helpers/old-folder.js");
    const { publish } = await import("./helpers/portal-net.js");
    const tree: any = new OldHAMT(w.net as any, { maxInlineEntries: 4 });
    for (let i = 0; i < 40; i++) await tree.insert(`f:n${i}.txt`, await contentRef(w, `right ${i}`));
    const leaf = tree.getRootNode().children.find((c: any) => c.type === "leaf" && !c.entries.some(([k]: any) => k === "f:n7.txt"));
    leaf.entries.push(["f:n7.txt", await contentRef(w, "misplaced")]);
    const leaf2 = tree.getRootNode().children.findLast((c: any) => c.type === "leaf" && c !== leaf && !c.entries.some(([k]: any) => k === "f:n8.txt"));
    leaf2.entries.push(["f:n8.txt", await contentRef(w, "right 8")]); // same content: one file
    const { hash } = await w.net.uploadBlob(new Blob([tree.serialise()]));
    await publish(w, "home/big", oldFolderBytes({ cid: hash, totalEntries: 42, depth: 1 }));

    const digest = hex((await contentRef(w, "misplaced")).hash).slice(0, 8);
    const names = await namesOf(w.cold(), "home/big");
    expect(new Set(names).size).toBe(names.length);
    expect(await w.cold().get("home/big/n7.txt")).toBe("right 7");
    expect(await w.cold().get(`home/big/n7 (recovered ${digest}).txt`)).toBe("misplaced");
    expect(names.filter((n) => n.startsWith("n8")).length).toBe(1);
    await w.cold().put("home/big/x.txt", "x");
    expect(await namesOf(w.cold(), "home/big")).toEqual([...names, "x.txt"].sort());
  });

  test("T4.12c a folder filled by beta.57 with and without WebAssembly: everything is found by name", async () => {
    const { OldHAMT } = await import("./helpers/hamt-beta57.js");
    const { oldFolderBytes } = await import("./helpers/old-folder.js");
    const { publish } = await import("./helpers/portal-net.js");
    const one: any = new OldHAMT(w.net as any, { maxInlineEntries: 100 });
    for (let i = 0; i < 150; i++) await one.insert(`f:n${i}.txt`, await contentRef(w, `with ${i}`));
    const other: any = await OldHAMT.deserialise(one.serialise(), w.net as any);
    // The hash beta.57 falls back to, copied from it.
    other.hasher.xxhash = { h64: (s: string) => {
      let h = 0n;
      for (const b of new TextEncoder().encode(s)) h = ((h << 5n) - h + BigInt(b)) & 0xffffffffffffffffn;
      return h || 1n;
    } };
    for (let i = 100; i < 250; i++) await other.insert(`f:n${i}.txt`, await contentRef(w, `without ${i}`));
    const { hash } = await w.net.uploadBlob(new Blob([other.serialise()]));
    await publish(w, "home/big", oldFolderBytes({ cid: hash, totalEntries: 300, depth: 0 }));

    const check = async () => {
      const c = w.cold();
      for (let i = 0; i < 100; i++) expect(await c.get(`home/big/n${i}.txt`)).toBe(`with ${i}`);
      for (let i = 150; i < 250; i++) expect(await c.get(`home/big/n${i}.txt`)).toBe(`without ${i}`);
      const names = await namesOf(c, "home/big");
      expect(new Set(names).size).toBe(names.length);
      // 100 to 149 were saved by both: each version is there, whether it was replaced or doubled.
      for (let i = 100; i < 150; i++) {
        const both = names.filter((n) => n.startsWith(`n${i}`));
        const texts = await Promise.all(both.map((n) => c.get(`home/big/${n}`)));
        expect(texts).toContain(`without ${i}`);
        expect(texts.length).toBeLessThanOrEqual(2);
      }
      return names;
    };
    const names = await check();
    await w.cold().createDirectory("home/big", "converts");
    expect((await check()).filter((n) => n !== "converts")).toEqual(names);
  });

  test("T4.16 what is hidden next to an unchanged tree is seen by an instance that knew the folder before", async () => {
    await thousand({});
    const c = w.cold();
    expect(await c.get("home/big/after.txt")).toBeUndefined();
    const listing = (await c.getMetadata("home/big"))!.sharding.root.cid;
    await hidden({ "after.txt": await contentRef(w, "after") });
    expect((await c.getMetadata("home/big", { fresh: true }))!.sharding.root.cid).toEqual(listing);
    expect(await c.get("home/big/after.txt", { fresh: true })).toBe("after");
    expect(await c.get("home/big/after.txt")).toBe("after");
  });

  test("T4.15 the '(recovered …)' name is already taken by something else: more digits, nothing is overwritten", async () => {
    const one = await contentRef(w, "version 1");
    const digest = hex(one.hash);
    await thousand({ "a.txt": one, [`a (recovered ${digest.slice(0, 8)}).txt`]: await contentRef(w, "somebody's own file") });
    await hidden({ "a.txt": await contentRef(w, "version 2") });
    const c = w.cold();
    expect(await c.get("home/big/a.txt")).toBe("version 2");
    expect(await c.get(`home/big/a (recovered ${digest.slice(0, 8)}).txt`)).toBe("somebody's own file");
    expect(await c.get(`home/big/a (recovered ${digest.slice(0, 16)}).txt`)).toBe("version 1");
  });
});

describe("R3: nothing of what is hidden is dropped", () => {
  const thousandWith = async (entries: Entry[], hidden: Map<string, FileRef>) => {
    const ref = await contentRef(w, "planted");
    for (let i = 0; entries.length < 1000; i++) entries.push([`f:p${i}.txt`, ref]);
    await writeOldFolder(w, "home/big", entries, { hidden: { files: hidden }, totalEntries: 1000 });
  };
  const contents = async (start: string) => {
    const c = w.cold();
    const names = (await namesOf(c, "home/big")).filter((n) => n.startsWith(start));
    return (await Promise.all(names.map((n) => c.get(`home/big/${n}`)))).sort();
  };

  for (const inTree of [false, true]) {
    test(`N3 two hidden names, cut in the middle of different emoji${inTree ? ", one of them also in the tree" : ""}: both files stay, before and after the conversion`, async () => {
      const [one, two] = [await contentRef(w, "one"), await contentRef(w, "two")];
      await thousandWith(inTree ? [["f:x\ud83c", two]] : [], new Map([["x\ud83d", one], ["x\ud83c", two]]));
      expect(await contents("x")).toEqual(["one", "two"]);
      await w.cold().put("home/big/new.txt", "converts");
      expect(await mark()).toBe("S5.pro/hamt2");
      expect(await contents("x")).toEqual(["one", "two"]);
    });
  }

  for (const where of ["hidden", "in the tree"]) {
    test(`N3 ${where}: a file that really has the name keeps it, before and after the conversion`, async () => {
      const [cut, real] = [await contentRef(w, "cut"), await contentRef(w, "real")];
      const both: Array<[string, FileRef]> = [["x\ud83d", cut], ["x\ufffd", real]];
      if (where === "hidden") await thousandWith([], new Map(both));
      else await thousandWith(both.map(([n, r]): Entry => [`f:${n}`, r]), new Map());
      const check = async () => {
        expect(await w.cold().get("home/big/x\ufffd")).toBe("real");
        expect(await contents("x")).toEqual(["cut", "real"]);
      };
      await check();
      await w.cold().put("home/big/new.txt", "converts");
      await check();
    });
  }

  test("N10 the same content without its key in the tree and with it hidden: the one with the key is kept, whatever name it gets", async () => {
    await w.fs.put("home/tmp/s.txt", "secret", ENCRYPT);
    const secret = await entryOf("home/tmp/s.txt");
    const digest = hex(secret.hash).slice(0, 8);
    const taken = `a (recovered ${digest}).txt`;
    const newer = await contentRef(w, "newer");
    // The tree has the newer version under the name, and the older one, without its key, under the
    // name a conversion would choose.
    await thousandWith([["f:a.txt", newer], [`f:${taken}`, secret]], new Map([["a.txt", secret]]));
    await saveLikeBeta57(w, "home/big", "f:a.txt", newer);
    const check = async () => {
      expect(await w.cold().get("home/big/a.txt")).toBe("newer");
      expect(await w.cold().get(`home/big/${taken}`)).toBe("secret");
      expect((await namesOf(w.cold(), "home/big")).filter((n) => n.startsWith("a")).length).toBe(2);
    };
    await check();
    await w.cold().put("home/big/new.txt", "converts");
    await check();
  });

  test("N10 a name that is twice in the tree, and hidden with its key", async () => {
    await w.fs.put("home/tmp/s.txt", "secret", ENCRYPT);
    const secret = await entryOf("home/tmp/s.txt");
    const tree: any = new OldHAMT(w.net as any, { maxInlineEntries: 4 });
    for (let i = 0; i < 40; i++) await tree.insert(`f:n${i}.txt`, fileRef(i));
    await tree.insert("f:a.txt", await contentRef(w, "other"));
    const wrongPlace = tree.getRootNode().children.find((c: any) => c.type === "leaf" && !c.entries.some(([k]: any) => k === "f:a.txt"));
    wrongPlace.entries.push(["f:a.txt", secret]);
    const { hash } = await w.net.uploadBlob(new Blob([tree.serialise()]));
    await publish(w, "home/big", oldFolderBytes({ cid: hash, totalEntries: 42, depth: 1 }, { files: new Map([["a.txt", secret]]) }));
    const check = async () => expect(await contents("a")).toEqual(["other", "secret"]);
    await check();
    await w.cold().put("home/big/new.txt", "converts");
    await check();
  });
});

describe("T5.3 a folder that cannot be read is never left out silently", () => {
  test("walk, copy and delete over a parent whose subfolder is in a form from the future", async () => {
    const { encodeS5 } = await import("../../src/fs/dirv1/cbor-config.js");
    const { publish } = await import("./helpers/portal-net.js");
    await w.fs.put("home/p/a.txt", "a");
    await w.fs.put("home/p/new-form/x.txt", "x");
    const d = decodeS5((await bytesOf(w, "home/p/new-form")).slice(2));
    d[0] = "S5.pro/hamt9";
    await publish(w, "home/p/new-form", new Uint8Array([0x5f, 0x5d, ...encodeS5(d)]));
    for (const call of [
      () => new DirectoryWalker(w.cold(), "home/p").count(),
      () => new BatchOperations(w.cold()).copyDirectory("home/p", "home/copy", { onError: "continue" }),
      () => new BatchOperations(w.cold()).deleteDirectory("home/p", { onError: "continue" }),
    ]) {
      expect((await errorOf(call())).code).toBe("S5_FOLDER_FORMAT");
    }
    expect(await w.cold().get("home/p/a.txt")).toBe("a");
  });
});
