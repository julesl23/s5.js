/**
 * Phase 3: folders with 1,000 entries and more, through the public functions.
 * Results are checked with a new instance (`cold()`): only what was stored counts.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { isS5DirectoryLoadError } from "../../src/fs/errors.js";
import { S5BlobNotFoundError } from "../../src/identity/errors.js";
import { HAMT } from "../../src/fs/hamt/hamt.js";
import { encodeS5 } from "../../src/fs/dirv1/cbor-config.js";
import { base64UrlNoPaddingEncode } from "../../src/util/base64.js";
import { DirectoryWalker } from "../../src/fs/utils/walker.js";
import { ABSENT_WORDS, World, blobOf, boot, bytesOf, errorOf, hex, keyOf, listAll, namesOf } from "./helpers/portal-net.js";
import { FS5Advanced } from "../../src/fs/fs5-advanced.js";
import { Entry, contentRef, fileRef, makeLarge, writeOldFolder } from "./helpers/old-folder.js";
import { treeBlobsOf, writeNewFolder } from "./helpers/new-folder.js";

const ENCRYPT = { encryption: { algorithm: "xchacha20-poly1305" as const } };

let w: World;
beforeEach(async () => {
  w = await boot();
});

/** A large folder with few entries: the tests of single operations need no thousand of them. */
async function largeWith(path: string, texts: Record<string, string>) {
  const at = path.lastIndexOf("/");
  await w.fs.createDirectory(path.slice(0, at), path.slice(at + 1));
  const entries: Entry[] = [];
  for (const [name, text] of Object.entries(texts)) entries.push([`f:${name}`, await contentRef(w, text)]);
  await writeOldFolder(w, path, entries);
}

describe("Phase 3: nothing is lost at the 1,000th entry", () => {
  test("T3.1 an encrypted file, its media type and its time are the same before and after", async () => {
    await makeLarge(w, "home/big", async () => {
      await w.fs.put("home/big/secret.txt", "the secret text", { ...ENCRYPT, timestamp: 1_650_000_000_000, mediaType: "text/x-note" });
      await w.fs.put("home/big/photo.png", new Uint8Array([1, 2, 3]), { timestamp: 1_650_000_001_000 });
      expect(await w.cold().get("home/big/secret.txt")).toBe("the secret text");
    });
    const c = w.cold();
    expect(await c.get("home/big/secret.txt")).toBe("the secret text");
    expect(await c.get("home/big/photo.png")).toEqual(new Uint8Array([1, 2, 3]));
    expect(await c.getMetadata("home/big/secret.txt")).toMatchObject({ mediaType: "text/x-note", timestamp: "2022-04-15T05:20:00.000Z", size: 15 });
    expect(await c.getMetadata("home/big/photo.png")).toMatchObject({ mediaType: "image/png", timestamp: "2022-04-15T05:20:01.000Z" });
    // And again after further saves by an instance that only knows the stored form.
    await w.cold().put("home/big/more.txt", "more", ENCRYPT);
    expect(await w.cold().get("home/big/secret.txt")).toBe("the secret text");
    expect(await w.cold().get("home/big/more.txt")).toBe("more");
    expect((await namesOf(w.cold(), "home/big")).length).toBe(1001);
  }, 60000);

  test("T3.2 subfolders made before and after the split: every call works on them", async () => {
    await makeLarge(w, "home/big", () => w.fs.put("home/big/before/x.txt", "x"));
    await w.cold().put("home/big/after/y.txt", "y");
    for (const [sub, file, text] of [["before", "x.txt", "x"], ["after", "y.txt", "y"]]) {
      const p = `home/big/${sub}`;
      const c = w.cold();
      expect(await c.get(`${p}/${file}`)).toBe(text);
      expect(await namesOf(c, p)).toEqual([file]);
      expect(await c.getMetadata(p)).toMatchObject({ type: "directory", name: sub, fileCount: 1, directoryCount: 0 });
      expect((await c.getMetadata(p))!.timestamp).toBeTypeOf("string");
      const key = await c.getPublicDirectoryKey(p);
      expect("ed" + hex(key)).toBe(await keyOf(c, p));
      const reader = await w.cold().getPublicDirectoryKey("home/big");
      expect(new TextDecoder().decode((await w.cold().readFromPublicDirectory(reader, `${sub}/${file}`))!)).toBe(text);
      expect(hex((await w.cold().getPublicDirectoryKeyFrom(reader, sub))!)).toBe(hex(key));
      await w.cold().put(`${p}/deeper/z.txt`, "z");
      expect(await w.cold().get(`${p}/deeper/z.txt`)).toBe("z");
      expect(await w.cold().repairDirectory(p)).toMatchObject({ repaired: false, reason: "loadable" });
      expect(await w.cold().delete(`${p}/${file}`)).toBe(true);
      expect(await namesOf(w.cold(), p)).toEqual(["deeper"]);
    }
    // A lost blob below a large folder can be repaired as anywhere else.
    w.net.missing.add(await blobOf(w, "home/big/before/deeper"));
    const err = await errorOf(w.cold().get("home/big/before/deeper/z.txt"));
    expect(err.path).toBe("home/big/before/deeper");
    expect(await w.cold().repairDirectory(err.path)).toMatchObject({ repaired: true });
  }, 60000);

  test("T3.3 a large folder inside a large folder", async () => {
    await makeLarge(w, "home/big", () => w.fs.createDirectory("home/big", "seed"));
    await makeLarge(w, "home/big/inner", () => w.fs.put("home/big/inner/secret.txt", "deep", ENCRYPT));
    expect(await w.cold().get("home/big/inner/secret.txt")).toBe("deep");
    await w.cold().put("home/big/inner/one-more.txt", "1");
    expect((await namesOf(w.cold(), "home/big/inner")).length).toBe(1001);
    expect((await namesOf(w.cold(), "home/big")).length).toBe(1001);
  }, 60000);

  test("T3.4 a tree of several levels: every save, replacement and deletion is there afterwards", async () => {
    await w.fs.createDirectory("home", "big");
    const ref = await contentRef(w, "planted");
    await writeNewFolder(w, "home/big", Array.from({ length: 400 }, (_, i): Entry => [`f:n${i}.txt`, ref]), 2);
    expect((await treeBlobsOf(w, "home/big")).length).toBeGreaterThan(2); // the listing and at least two levels below it
    for (let i = 0; i < 12; i++) {
      await w.cold().put(`home/big/new${i}.txt`, `new ${i}`);
      await w.cold().put(`home/big/n${i}.txt`, `replaced ${i}`);
      expect(await w.cold().delete(`home/big/n${100 + i}.txt`)).toBe(true);
    }
    const c = w.cold();
    const names = new Set(await namesOf(c, "home/big"));
    expect(names.size).toBe(400);
    for (let i = 0; i < 12; i++) {
      expect(await c.get(`home/big/new${i}.txt`)).toBe(`new ${i}`);
      expect(await c.get(`home/big/n${i}.txt`)).toBe(`replaced ${i}`);
      expect(names.has(`n${100 + i}.txt`)).toBe(false);
    }
    expect((await c.getMetadata("home/big"))!.fileCount).toBe(400);
  }, 60000);
});

describe("Phase 3: listing", () => {
  test("T3.5 / T3.7 pages of 100 through 1,100 entries: each name once; a beta.57 cursor continues", async () => {
    await makeLarge(w, "home/big", () => w.fs.createDirectory("home/big", "sub"));
    for (let i = 0; i < 100; i++) await w.fs.put(`home/big/x${i}.txt`, "x");
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const items = await listAll(w.cold(), "home/big", { limit: 100, cursor });
      if (items.length === 0) break;
      seen.push(...items.map((e) => e.name));
      cursor = items.at(-1)!.cursor;
    }
    expect(seen.length).toBe(1100);
    expect(new Set(seen).size).toBe(1100);

    // Cursors of beta.57 also carry a time and a position list; name and type are what counts.
    const all = await listAll(w.cold(), "home/big");
    const old = base64UrlNoPaddingEncode(encodeS5({ position: all[499].name, type: all[499].type, timestamp: undefined, path: [3, 7] }));
    expect((await listAll(w.cold(), "home/big", { cursor: old })).map((e) => e.name)).toEqual(all.slice(500).map((e) => e.name));
    await expect(listAll(w.cold(), "home/big", { cursor: "nonsense" })).rejects.toThrow(/Invalid cursor/);
  }, 60000);

  test("T3.6 additions, deletions and the deletion of the cursor's own entry between two pages", async () => {
    const ref = await contentRef(w, "planted");
    await w.fs.createDirectory("home", "big");
    await writeNewFolder(w, "home/big", Array.from({ length: 600 }, (_, i): Entry => [`f:n${i}.txt`, ref]), 100);
    const before = (await listAll(w.cold(), "home/big")).map((e) => e.name);
    const gone = new Set<string>();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let round = 0; ; round++) {
      const page = await listAll(w.cold(), "home/big", { limit: 100, cursor });
      seen.push(...page.map((e) => e.name));
      if (page.length < 100) break;
      cursor = page.at(-1)!.cursor;
      // The entry the cursor names, one that was listed, one that may not have been, and a new one.
      for (const n of [page.at(-1)!.name, page[50].name, before[before.length - 1 - 7 * round]]) {
        if (!gone.has(n) && (await w.cold().delete(`home/big/${n}`))) gone.add(n);
      }
      await w.cold().put(`home/big/new${round}.txt`, "new");
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(before.filter((n) => !gone.has(n) && !seen.includes(n))).toEqual([]);
  });

  test("T3.9 the same files listed from a small and from a large folder: same fields, types and values", async () => {
    const fill = async (path: string) => {
      const at = { timestamp: 1_650_000_000_000 };
      await w.fs.put(`${path}/a.txt`, "a", at);
      await w.fs.put(`${path}/b.bin`, new Uint8Array([1]), at);
      await w.fs.put(`${path}/c`, { some: "object" }, at);
      await w.fs.put(`${path}/d.txt`, "secret", { ...at, ...ENCRYPT });
      await w.fs.createDirectory(path, "sub");
    };
    await w.fs.createDirectory("home", "small");
    await fill("home/small");
    await makeLarge(w, "home/large", () => fill("home/large"));
    const view = async (path: string) =>
      (await listAll(w.cold(), path))
        .filter((e) => /^(a\.txt|b\.bin|c|d\.txt|sub)$/.test(e.name))
        .map(({ cursor, ...e }) => ({ ...e, ...(e.type === "directory" ? { timestamp: typeof e.timestamp } : {}) }))
        .sort((x, y) => (x.name < y.name ? -1 : 1));
    const small = await view("home/small");
    expect(small.length).toBe(5);
    expect(await view("home/large")).toEqual(small);
    for (const name of ["a.txt", "b.bin", "c", "d.txt"]) {
      const { ...a } = await w.cold().getMetadata(`home/small/${name}`);
      const { ...b } = await w.cold().getMetadata(`home/large/${name}`);
      // The key of the encrypted file differs by nature.
      if (name === "d.txt") delete a.custom, delete b.custom;
      expect(b).toEqual(a);
    }
  }, 60000);

  test("T3.17 a save while a listing is running: the listing shows the old state completely", async () => {
    await largeWith("home/big", Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`n${i}.txt`, `${i}`])));
    await w.fs.put("home/big/converted.txt", "x");
    const fs = w.cold();
    const before = await namesOf(fs, "home/big");
    const seen: string[] = [];
    for await (const e of fs.list("home/big")) {
      if (seen.push(e.name) === 3) {
        for (let i = 0; i < 40; i++) if (i % 2) await fs.delete(`home/big/n${i}.txt`);
        await fs.put("home/big/new.txt", "new");
      }
    }
    expect(seen.sort()).toEqual(before);
    expect((await namesOf(w.cold(), "home/big")).length).toBe(22);
  });
});

describe("Phase 3: findings of the review", () => {
  test("T3.18 the folder gets its 1,000th entry between two pages: entries may repeat, none is left out", async () => {
    await w.fs.createDirectory("home", "big");
    const uri = await (w.fs as any)._preprocessLocalPath("home/big");
    (await (w.fs as any).runTransactionOnDirectory(uri, async (d: any) => {
      for (let i = 0; i < 999; i++) d.files.set(`p${i}`, fileRef(i));
      return d;
    })).unwrap();
    const first = await listAll(w.cold(), "home/big", { limit: 300 });
    await w.fs.put("home/big/last.txt", "last");
    const rest = await listAll(w.cold(), "home/big", { cursor: first.at(-1)!.cursor });
    expect(new Set([...first, ...rest].map((e) => e.name)).size).toBe(1000);

    // And the other way round: emptied and filled again.
    const page = await listAll(w.cold(), "home/big", { limit: 300 });
    (await (w.fs as any).runTransactionOnDirectory(uri, async () => ({
      magic: "S5.pro", header: {}, dirs: new Map(), files: new Map([["p1", fileRef(1)], [page.at(-1)!.name, fileRef(2)], ["p2", fileRef(3)]]),
    }))).unwrap();
    expect((await listAll(w.cold(), "home/big", { cursor: page.at(-1)!.cursor })).length).toBe(3);
  });

  for (const size of ["small", "large"]) {
    test(`T3.19 an app that changes what it was given does not change what is stored (${size} folder)`, async () => {
      if (size === "large") await largeWith("home/f", { "a.txt": "a" });
      const fs = w.cold();
      await fs.put("home/f/plain.txt", "plain");
      await fs.put("home/f/secret.txt", "secret", ENCRYPT);
      const wipe = (v: any): void => {
        if (v instanceof Uint8Array || Array.isArray(v)) v.fill(0);
        else if (v instanceof Map) v.forEach(wipe);
        else if (v && typeof v === "object") Object.values(v).forEach(wipe);
      };
      for (let round = 0; round < 2; round++) {
        wipe(await new FS5Advanced(fs).pathToCID("home/f/plain.txt"));
        for (const p of ["home/f", "home/f/plain.txt", "home/f/secret.txt"]) wipe(await fs.getMetadata(p));
        // The same instance, which still has the folder in memory...
        expect(await fs.get("home/f/plain.txt")).toBe("plain");
        expect(await fs.get("home/f/secret.txt")).toBe("secret");
        // ... and what it stores next.
        await fs.put(`home/f/unrelated${round}.txt`, "x");
      }
      for (const c of [fs, w.cold()]) {
        expect(await c.get("home/f/plain.txt")).toBe("plain");
        expect(await c.get("home/f/secret.txt")).toBe("secret");
      }
    });
  }

  test("T3.20 a root folder that is large: home and archive are found, and restored if missing", async () => {
    const root = await (w.fs as any)._loadDirectory("");
    const extra: Entry[] = Array.from({ length: 5 }, (_, i): Entry => [`f:x${i}`, fileRef(i)]);
    const ks = await (w.fs as any)._deriveKeySetForPath("");
    const { encryptMutableBytes } = await import("../../src/encryption/mutable.js");
    const { DirV1Serialiser } = await import("../../src/fs/dirv1/serialisation.js");
    await writeNewFolder(w, "", [["d:home", root.dirs.get("home")], ...extra], 100);
    // The root is the one folder that is encrypted.
    const plain = DirV1Serialiser.deserialise(await bytesOf(w, ""));
    const { publish } = await import("./helpers/portal-net.js");
    await publish(w, "", await encryptMutableBytes(DirV1Serialiser.serialise(plain), ks.encryptionKey, w.net.crypto));

    await w.cold().ensureIdentityInitialized();
    expect(await namesOf(w.cold(), "")).toEqual(["archive", "home", "x0", "x1", "x2", "x3", "x4"]);
    await w.cold().put("archive/a.txt", "a");
    expect(await w.cold().get("archive/a.txt")).toBe("a");
  });

  test("T3.21 a walk reports an entry once, even if the app deletes it at that moment", async () => {
    for (let i = 0; i < 5; i++) await w.fs.put(`home/s/f${i}.txt`, "x");
    const fs = w.cold();
    const seen: string[] = [];
    for await (const e of new DirectoryWalker(fs, "home/s").walk()) {
      seen.push(e.name);
      if (e.name === "f4.txt") await fs.delete("home/s/f4.txt");
      if (seen.length > 20) break;
    }
    expect(seen).toEqual(["f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt"]);
  });

  test("T3.22 a save sends a small part of a large folder", async () => {
    await w.fs.createDirectory("home", "big");
    await writeOldFolder(w, "home/big", Array.from({ length: 20000 }, (_, i): Entry => [`f:n${i}.txt`, fileRef(i)]));
    const sentBy = async (save: () => Promise<unknown>) => {
      w.net.uploads.length = 0;
      await save();
      return w.net.uploads.reduce((n, d) => n + w.net.blobs.get(d)!.length, 0);
    };
    expect(await sentBy(() => w.cold().put("home/big/converts.txt", "x"))).toBeGreaterThan(1_000_000); // once
    expect(await sentBy(() => w.cold().put("home/big/new.txt", "new", ENCRYPT))).toBeLessThan(100_000);
  }, 60000);
});

describe("Phase 3: counts, createFile, emptied folders", () => {
  test("T3.10 createFile in a large folder is listed and found; the same name is refused; the 1,000th entry splits", async () => {
    await largeWith("home/big", { "a.txt": "a" });
    await w.cold().createFile("home/big", "made.txt", { ts: 1_700_000_000, data: "x" }, "text/plain");
    expect(await namesOf(w.cold(), "home/big")).toEqual(["a.txt", "made.txt"]);
    expect(await w.cold().getMetadata("home/big/made.txt")).toMatchObject({ mediaType: "text/plain", timestamp: "2023-11-14T22:13:20.000Z" });
    await expect(w.cold().createFile("home/big", "made.txt", { ts: 1, data: "x" })).rejects.toThrow(
      "Directory already contains a file with the same name"
    );
    await expect(w.cold().createFile("home/big", "a.txt", { ts: 1, data: "x" })).rejects.toThrow("same name");

    await w.fs.createDirectory("home", "edge");
    const uri = await (w.fs as any)._preprocessLocalPath("home/edge");
    (await (w.fs as any).runTransactionOnDirectory(uri, async (d: any) => {
      for (let i = 0; i < 999; i++) d.files.set(`p${i}`, fileRef(i));
      return d;
    })).unwrap();
    await w.fs.createFile("home/edge", "last", { ts: 1, data: "x" });
    expect((await w.cold().getMetadata("home/edge"))!.sharding).toBeDefined();
    expect((await namesOf(w.cold(), "home/edge")).length).toBe(1000);
  });

  test("T3.11 fileCount and directoryCount after adding, replacing twice and deleting", async () => {
    await largeWith("home/big", { "a.txt": "a", "b.txt": "b", "c.txt": "c" });
    const counts = async () => {
      const m = (await w.cold().getMetadata("home/big"))!;
      return [m.fileCount, m.directoryCount];
    };
    expect(await counts()).toEqual([3, 0]);
    await w.cold().createDirectory("home/big", "sub");
    await w.cold().put("home/big/d.txt", "d");
    expect(await counts()).toEqual([4, 1]);
    await w.cold().put("home/big/d.txt", "d2");
    await w.cold().put("home/big/d.txt", "d3");
    expect(await counts()).toEqual([4, 1]);
    await w.cold().delete("home/big/a.txt");
    await w.cold().delete("home/big/sub");
    expect(await counts()).toEqual([3, 0]);
  });

  test("T3.12 an emptied large folder is an ordinary empty folder again: deletable, and usable", async () => {
    await largeWith("home/big", { "a.txt": "a", "b.txt": "b" });
    for (const n of ["a.txt", "b.txt"]) expect(await w.cold().delete(`home/big/${n}`)).toBe(true);
    expect(await namesOf(w.cold(), "home/big")).toEqual([]);
    expect((await w.cold().getMetadata("home/big"))!.sharding).toBeUndefined();
    expect(Buffer.from((await bytesOf(w, "home/big")).slice(3, 10)).toString()).toBe("fS5.pro"); // the plain form
    await w.cold().put("home/big/again.txt", "again");
    expect(await w.cold().get("home/big/again.txt")).toBe("again");
    await w.cold().delete("home/big/again.txt");
    expect(await w.cold().delete("home/big")).toBe(true);
    expect(await namesOf(w.cold(), "home")).toEqual([]);
  });

  test("T3.13 an empty subfolder of a large folder can be deleted, a filled one cannot", async () => {
    await makeLarge(w, "home/big", async () => {
      await w.fs.createDirectory("home/big", "empty");
      await w.fs.put("home/big/filled/x.txt", "x");
    });
    const before = w.net.sets.length;
    expect(await w.cold().delete("home/big/filled")).toBe(false);
    expect(w.net.sets.length).toBe(before);
    expect(await w.cold().delete("home/big/empty")).toBe(true);
    const names = await namesOf(w.cold(), "home/big");
    expect(names).toContain("filled");
    expect(names).not.toContain("empty");
    expect(await w.cold().get("home/big/filled/x.txt")).toBe("x");
  }, 60000);
});

describe("Phase 3: other tabs, failures, cost", () => {
  /** Let another tab act once, just before this tab's save to `path` is judged. */
  async function anotherTabFirst(path: string, act: () => Promise<unknown>) {
    const key = await keyOf(w.fs, path);
    w.net.beforeSet = async (entry) => {
      if (hex(entry.pk) !== key) return;
      w.net.beforeSet = undefined;
      await act();
    };
  }

  test("T3.14 two tabs save into one large folder, in turn and at the same moment: both files stay", async () => {
    await largeWith("home/big", { "a.txt": "a" });
    const [one, two] = [w.cold(), w.cold()];
    await one.put("home/big/1.txt", "1");
    await two.put("home/big/2.txt", "2");
    await anotherTabFirst("home/big", () => two.put("home/big/3.txt", "3"));
    await one.put("home/big/4.txt", "4");
    expect(await namesOf(w.cold(), "home/big")).toEqual(["1.txt", "2.txt", "3.txt", "4.txt", "a.txt"]);
  });

  test("TB.3 the answer of delete() inside a large folder when another tab was first", async () => {
    await largeWith("home/big", { "a.txt": "a", "b.txt": "b" });
    await w.fs.createDirectory("home/big", "sub");
    await anotherTabFirst("home/big", () => w.cold().delete("home/big/a.txt"));
    expect(await w.fs.delete("home/big/a.txt")).toBe(false);
    await anotherTabFirst("home/big", async () => {
      await w.cold().put("home/big/sub/rome.txt", "rome");
      await w.cold().put("home/big/other.txt", "x");
    });
    expect(await w.fs.delete("home/big/sub")).toBe(false);
    expect(await w.cold().get("home/big/sub/rome.txt")).toBe("rome");
  });

  test("T3.15 a part of the tree cannot be loaded: typed error with the folder's path; a save writes nothing", async () => {
    await w.fs.createDirectory("home", "big");
    const ref = await contentRef(w, "planted");
    await writeNewFolder(w, "home/big", Array.from({ length: 400 }, (_, i): Entry => [`f:n${i}.txt`, ref]), 2);
    await w.fs.put("home/big/x.txt", "x");
    const levels = await treeBlobsOf(w, "home/big");
    w.net.missing.add(levels[0][0]);
    const sets = w.net.sets.length;
    for (const call of [
      () => w.cold().get("home/big/x.txt"),
      () => listAll(w.cold(), "home/big"),
      () => w.cold().getMetadata("home/big/x.txt"),
      () => w.cold().get("home/big/sub/y.txt"),
      () => w.cold().put("home/big/y.txt", "y"),
      () => w.cold().delete("home/big/x.txt"),
      () => new DirectoryWalker(w.cold(), "home").count(),
    ]) {
      const err = await errorOf(call());
      expect(isS5DirectoryLoadError(err)).toBe(true);
      expect(err).toMatchObject({ retryable: true, reason: "blob-unavailable", path: "home/big" });
      expect(err.publicKey).toBe(await keyOf(w.fs, "home/big"));
      expect(err.message).not.toMatch(ABSENT_WORDS);
    }
    // Advance review, AB-5: the folder blob is there, the list of its entries is not. That is not "loadable".
    expect(await w.cold().repairDirectory("home/big")).toMatchObject({ repaired: false, reason: "entries-unavailable" });

    // Only an inner node is missing: never "not there", never a shorter list.
    w.net.missing.clear();
    w.net.missing.add(levels[2][0]);
    const missing: string[] = [];
    for (let i = 0; i < 400; i++) {
      const r = await w.cold().getMetadata(`home/big/n${i}.txt`).catch((e) => e);
      if (r?.type === "file") continue;
      expect(r).toMatchObject({ code: "S5_DIRECTORY_LOAD_ERROR", retryable: true, path: "home/big" });
      missing.push(`n${i}.txt`);
    }
    expect(missing.length).toBeGreaterThan(0);
    expect(missing.length).toBeLessThan(40);
    for (const call of [
      () => listAll(w.cold(), "home/big"),
      () => w.cold().put(`home/big/${missing[0]}`, "y"),
      () => w.cold().delete(`home/big/${missing[0]}`),
    ]) {
      expect(await errorOf(call())).toMatchObject({ code: "S5_DIRECTORY_LOAD_ERROR", path: "home/big" });
    }
    expect(await w.cold().repairDirectory("home/big")).toMatchObject({ repaired: false, reason: "entries-unavailable" });
    expect(w.net.sets.length).toBe(sets);
    w.net.missing.clear();
    expect(await w.cold().get("home/big/x.txt")).toBe("x");
    expect(await w.cold().repairDirectory("home/big")).toMatchObject({ repaired: false, reason: "loadable" });
  }, 60000);

  test("T3.16 200 reads from one large folder download its list of entries once", async () => {
    await makeLarge(w, "home/big");
    const c = w.cold();
    const listing = hex((await c.getMetadata("home/big"))!.sharding.root.cid.slice(1));
    w.net.downloads.length = 0;
    for (let i = 0; i < 200; i++) expect((await c.getMetadata(`home/big/p${i}.txt`))!.size).toBe(7);
    expect(w.net.downloads.filter((d) => d === listing).length).toBeLessThanOrEqual(1);
  }, 60000);
});

describe("Phase 3: findings of the code review", () => {
  test("T3.24 names cut in the middle of an emoji that are in a small folder when it becomes large: every file stays", async () => {
    await w.fs.createDirectory("home", "f");
    const uri = await (w.fs as any)._preprocessLocalPath("home/f");
    (await (w.fs as any).runTransactionOnDirectory(uri, async (d: any) => {
      for (let i = 0; i < 996; i++) d.files.set(`p${i}`, fileRef(i));
      // As some browsers decode them: two names that become the same one when they are stored.
      d.files.set("x\ud83d", fileRef(1001));
      d.files.set("x\ud83c", fileRef(1002));
      const entries = await (w.fs as any)._entriesForChange(d, new Uint8Array(32));
      await entries.set("f:q1", fileRef(1));
      await entries.set("f:q2", fileRef(2));
      await entries.store();
      return d;
    })).unwrap();
    const all = await listAll(w.cold(), "home/f");
    expect(all.length).toBe(1000);
    expect(new Set(all.map((e) => e.name)).size).toBe(1000);
    for (const e of all) expect((await w.cold().getMetadata(`home/f/${e.name}`))?.type).toBe("file");
  });

  test("T3.25 the root folder is encrypted, so its entries never go into a tree that is not", async () => {
    const root = await (w.fs as any)._preprocessLocalPath("");
    (await (w.fs as any).runTransactionOnDirectory(root, async (d: any) => {
      for (let i = 0; i < 1100; i++) d.files.set(`private-name-${i}`, fileRef(i));
      return d;
    })).unwrap();
    w.net.uploads.length = 0;
    await w.cold().createDirectory("", "one-more");
    const readable = w.net.uploads.filter((d) => Buffer.from(w.net.blobs.get(d)!).includes("private-name-"));
    expect(readable).toEqual([]);
    expect((await namesOf(w.cold(), "")).length).toBe(1103);
    await w.cold().put("home/x.txt", "x");
    expect(await w.cold().get("home/x.txt")).toBe("x");
  });
});

describe("R2: after an interruption, and parts that are gone for good", () => {
  /** A large folder of 400 files in a tree of several levels, and the digests of its blobs by level. */
  async function deepFolder() {
    await w.fs.createDirectory("home", "big");
    const refs: Entry[] = [];
    for (let i = 0; i < 400; i++) refs.push([`f:n${i}.txt`, await contentRef(w, `text ${i}`)]);
    await writeNewFolder(w, "home/big", refs, 2);
    return treeBlobsOf(w, "home/big");
  }
  /** Every configured portal says that this blob is not stored there (beta.57, `blob-not-found`). */
  function goneForGood(...digests: string[]) {
    const download = w.net.downloadBlobAsBytes.bind(w.net);
    w.net.downloadBlobAsBytes = async (hash) => {
      if (!digests.includes(hex(hash.slice(-32)))) return download(hash);
      throw new S5BlobNotFoundError("Blob is not stored on any configured portal", { cid: "zCID", cached: false, attempts: [] });
    };
  }

  test("T3.26 (R2-4a) the list of entries was unavailable for a moment: the same instance reads the folder as soon as it is back", async () => {
    const [[listing]] = await deepFolder();
    const c = w.cold();
    w.net.missing.add(listing);
    expect(await errorOf(c.get("home/big/n1.txt"))).toMatchObject({ code: "S5_DIRECTORY_LOAD_ERROR", retryable: true });
    w.net.missing.clear();
    expect(await c.get("home/big/n1.txt")).toBe("text 1");
  });

  test("T3.27 (R2-4b) the same for an inner node", async () => {
    const levels = await deepFolder();
    const c = w.cold();
    for (const d of levels[1]) w.net.missing.add(d);
    const name = await (async () => {
      for (let i = 0; i < 400; i++) if (isS5DirectoryLoadError(await c.get(`home/big/n${i}.txt`).catch((e) => e))) return i;
      throw new Error("no name leads below the listing");
    })();
    w.net.missing.clear();
    expect(await c.get(`home/big/n${name}.txt`)).toBe(`text ${name}`);
    expect((await listAll(c, "home/big")).length).toBe(400);
  });

  test("T3.28 (R2-4d) repairDirectory asks the network, not the memory of an instance that has read the folder", async () => {
    const levels = await deepFolder();
    for (const digest of [levels[0][0], levels[1][0]]) {
      const c = w.cold();
      expect((await listAll(c, "home/big")).length).toBe(400);
      w.net.missing.add(digest);
      expect(await c.repairDirectory("home/big")).toMatchObject({ repaired: false, reason: "entries-unavailable" });
      w.net.missing.clear();
      expect(await c.repairDirectory("home/big")).toMatchObject({ repaired: false, reason: "loadable" });
    }
  });

  test("T3.29 (R2-4e) a node loaded ahead fails and nobody comes to it: no unhandled rejection", async () => {
    const levels = await deepFolder();
    for (const d of levels[1].slice(1)) w.net.missing.add(d);
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", note);
    try {
      const tree = await HAMT.deserialise(w.net.blobs.get(levels[0][0])!, w.net as any);
      const entries = tree.entries(undefined, 3);
      // As far as the first node: that one is there, those behind it are asked for in advance.
      while (w.net.downloads.filter((d) => levels[1].includes(d)).length < 3) expect((await entries.next()).done).toBe(false);
      await entries.return!(undefined);
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      process.off("unhandledRejection", note);
    }
    expect(unhandled).toEqual([]);
  });

  test("T3.30 (R2-5) cidToPath and getByCID with a part gone for good: the load error, never 'there is no such content'", async () => {
    const levels = await deepFolder();
    await w.fs.put("home/other/found.txt", "found elsewhere");
    const elsewhere = await new FS5Advanced(w.fs).pathToCID("home/other/found.txt");
    const nowhere = new Uint8Array(32).fill(9);
    for (const gone of [levels[0][0], levels[1][0], await blobOf(w, "home/big")]) {
      const own = w.net.downloadBlobAsBytes;
      goneForGood(gone);
      for (const call of [
        () => new FS5Advanced(w.cold()).cidToPath(nowhere),
        () => new FS5Advanced(w.cold()).getByCID(nowhere),
      ]) {
        const err = await errorOf(call());
        expect(err).toMatchObject({ code: "S5_DIRECTORY_LOAD_ERROR", reason: "blob-not-found", retryable: false, path: "home/big" });
        expect(err.message).not.toMatch(ABSENT_WORDS);
      }
      // What lies elsewhere is still found, whichever comes first.
      expect(await new FS5Advanced(w.cold()).cidToPath(elsewhere)).toBe("home/other/found.txt");
      expect(await new FS5Advanced(w.cold()).getByCID(elsewhere)).toBe("found elsewhere");
      w.net.downloadBlobAsBytes = own;
    }
    // Everything is readable again: a certain answer again.
    expect(await new FS5Advanced(w.cold()).cidToPath(nowhere)).toBeNull();
    expect((await errorOf(new FS5Advanced(w.cold()).getByCID(nowhere))).message).toBe("CID not found in file system");
  }, 60000);

  test("T3.31 (R2-8) repairDirectory of a subfolder works although a part of its large parent is missing", async () => {
    await deepFolder();
    await w.fs.put("home/big/sub/x.txt", "x");
    const levels = await treeBlobsOf(w, "home/big");
    const lost = await blobOf(w, "home/big/sub");
    w.net.missing.add(lost);
    for (const d of levels.slice(1).flat()) w.net.missing.add(d);
    expect(await w.cold().repairDirectory("home/big/sub")).toMatchObject({ repaired: true, path: "home/big/sub" });
    // The parent was not touched, and leads to the repaired folder as soon as it is whole again.
    w.net.missing.clear();
    await w.cold().put("home/big/sub/x.txt", "x again");
    expect(await w.cold().get("home/big/sub/x.txt")).toBe("x again");
    expect((await listAll(w.cold(), "home/big")).length).toBe(401);
  });
});
