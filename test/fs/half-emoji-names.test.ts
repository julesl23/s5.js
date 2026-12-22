/**
 * Names that do not come back unchanged after storing: half an emoji at the end
 * ("Holiday photos 😀".slice(0, 16)), and an invisible U+FEFF at the beginning of a long name.
 *
 * NEW files and folders with such a name are refused. What earlier releases have saved under one
 * stays usable by exactly that name (R2-2), and no file may be replaced or deleted because its name
 * only looks the same.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { DirV1Serialiser } from "../../src/fs/dirv1/serialisation.js";
import { decodeS5, encodeS5 } from "../../src/fs/dirv1/cbor-config.js";
import { FS5Advanced } from "../../src/fs/fs5-advanced.js";
import { isS5InvalidPathError } from "../../src/fs/errors.js";
import { BatchOperations } from "../../src/fs/utils/batch.js";
import { ABSENT_WORDS, World, boot, bytesOf, errorOf, keyOf, listAll, namesOf, publish, textOf } from "./helpers/portal-net.js";
import { contentRef, fileRef, plant, splitLikeBeta57 } from "./helpers/old-folder.js";

const HALF = "Holiday photos 😀".slice(0, 16);
const STORABLE = "Holiday photos \ufffd";

let w: World;
/** `home/f` as beta.57 leaves it: the names go into the folder blob as the app gave them. */
beforeEach(async () => {
  w = await boot();
  await w.fs.put("home/f/a.txt", "a");
  await w.fs.put(`home/f/SUB/x.txt`, "below");
  const dir = DirV1Serialiser.deserialise(await bytesOf(w, "home/f"));
  dir.files.set(HALF, await contentRef(w, "precious"));
  await publish(w, "home/f", DirV1Serialiser.serialise(dir));
});

/** Give a subfolder its name in the parent's blob only: its address follows from the storable form. */
async function halfFolder() {
  await w.fs.put(`home/f/${STORABLE}/x.txt`, "inside");
  const dir = DirV1Serialiser.deserialise(await bytesOf(w, "home/f"));
  dir.dirs.set(HALF, dir.dirs.get(STORABLE)!);
  dir.dirs.delete(STORABLE);
  await publish(w, "home/f", DirV1Serialiser.serialise(dir));
}

describe("R2-2 a small folder with such a name, saved by an earlier release", () => {
  test("(guard) the decoder gives the half back", () => {
    expect(decodeS5(encodeS5([HALF]))).toEqual([HALF]);
    expect(HALF).not.toBe(STORABLE);
  });

  test("get, getMetadata, pathToCID: found; also by the name list() gives", async () => {
    const c = w.cold();
    expect(await c.get(`home/f/${HALF}`)).toBe("precious");
    expect(await c.getMetadata(`home/f/${HALF}`)).toMatchObject({ type: "file", size: 8 });
    expect((await new FS5Advanced(c).pathToCID(`home/f/${HALF}`)).length).toBe(32);
    const listed = (await namesOf(c, "home/f")).filter((n) => n.startsWith("Holiday"));
    expect(listed.length).toBe(1);
    expect(await c.get(`home/f/${listed[0]}`)).toBe("precious");
  });

  test("put replaces the file: no second copy", async () => {
    await w.cold().put(`home/f/${HALF}`, "new content");
    const listed = (await namesOf(w.cold(), "home/f")).filter((n) => n.startsWith("Holiday"));
    expect(listed.length).toBe(1);
    expect(await w.cold().get(`home/f/${HALF}`)).toBe("new content");
    expect(await w.cold().get(`home/f/${listed[0]}`)).toBe("new content");
  });

  test("delete removes it, and only it", async () => {
    expect(await w.cold().delete(`home/f/${HALF}`)).toBe(true);
    expect(await w.cold().get(`home/f/${HALF}`)).toBeUndefined();
    expect(await namesOf(w.cold(), "home/f")).toEqual(["SUB", "a.txt"]);
    // Saving it again would create it, and that is refused.
    expect(isS5InvalidPathError(await errorOf(w.cold().put(`home/f/${HALF}`, "again")))).toBe(true);
    expect(await namesOf(w.cold(), "home/f")).toEqual(["SUB", "a.txt"]);
  });

  test("a folder of that name: what lies below it is found, can be added to, and the folder is not made twice", async () => {
    await halfFolder();
    expect(await w.cold().get(`home/f/${HALF}/x.txt`)).toBe("inside");
    await w.cold().put(`home/f/${HALF}/y.txt`, "more");
    expect(await namesOf(w.cold(), `home/f/${HALF}`)).toEqual(["x.txt", "y.txt"]);
    await expect(w.cold().createDirectory("home/f", HALF)).rejects.toThrow(/same name/);
    expect((await listAll(w.cold(), "home/f")).filter((e) => e.type === "directory" && e.name.startsWith("Holiday")).length).toBe(1);
    expect(await w.cold().delete(`home/f/${HALF}/x.txt`)).toBe(true);
    expect(await w.cold().delete(`home/f/${HALF}/y.txt`)).toBe(true);
    expect(await w.cold().delete(`home/f/${HALF}`)).toBe(true);
    expect((await namesOf(w.cold(), "home/f")).filter((n) => n.startsWith("Holiday")).length).toBe(1); // the file
  });

  test("the folder becomes large: both the file and the folder are found by the same names as before", async () => {
    await halfFolder();
    const dir = DirV1Serialiser.deserialise(await bytesOf(w, "home/f"));
    for (let i = 0; i < 1000; i++) dir.files.set(`p${i}`, fileRef(i));
    await publish(w, "home/f", DirV1Serialiser.serialise(dir));
    await w.cold().put("home/f/one-more.txt", "x");
    expect(decodeS5((await bytesOf(w, "home/f")).slice(2))[0]).toBe("S5.pro/hamt2");
    expect(await w.cold().get(`home/f/${HALF}`)).toBe("precious");
    expect(await w.cold().get(`home/f/${HALF}/x.txt`)).toBe("inside");
  });
});

/** Change the folder blob of `home/f` directly, as another release would have written it. */
async function edit(change: (dir: any) => void | Promise<void>) {
  const dir = DirV1Serialiser.deserialise(await bytesOf(w, "home/f"));
  await change(dir);
  await publish(w, "home/f", DirV1Serialiser.serialise(dir));
}
/** `home/f` with as many plain files as make it large. */
async function grow() {
  const { files, dirs } = DirV1Serialiser.deserialise(await bytesOf(w, "home/f"));
  const ref = await contentRef(w, "planted");
  await plant(w, "home/f", Array.from({ length: 999 - files.size - dirs.size }, (_, i): [string, any] => [`p${i}.txt`, ref]));
  await w.fs.put("home/f/last.txt", "last");
  expect(decodeS5((await bytesOf(w, "home/f")).slice(2))[0]).toBe("S5.pro/hamt2");
}
const DAMAGED = "Holiday photos \ufffd\ufffd\ufffd"; // as cbor-x reads HALF since 1.6.5
const OTHER = "Holiday photos \ud83c"; // cut in another emoji
const MARKED = `\ufeff${"n".repeat(80)}`;
const LONG = `${"x".repeat(80)}\ud83d`;

describe("something new under a name that changes when it is stored", () => {
  for (const size of ["small", "large"]) {
    test(`refused before anything is uploaded or created (${size} folder)`, async () => {
      if (size === "large") await grow();
      const [uploads, sets] = [w.net.uploads.length, w.net.sets.length];
      for (const name of [OTHER, LONG, MARKED, "\ud83d", "\udc00x"]) {
        const attempts: Array<[string, () => Promise<unknown>]> = [
          ["put", () => w.cold().put(`home/f/${name}`, "x")],
          ["put, encrypted", () => w.cold().put(`home/f/${name}`, "x", { encryption: { algorithm: "xchacha20-poly1305" } })],
          ["put into a new folder", () => w.cold().put(`home/f/${name}/x.txt`, "x")],
          ["put further down", () => w.cold().put(`home/f/${name}/deep/x.txt`, "x")],
          ["put below something new", () => w.cold().put(`home/new/${name}`, "x")],
          ["createDirectory", () => w.cold().createDirectory("home/f", name)],
          ["createFile", () => w.cold().createFile("home/f", name, { ts: 1, data: "x" })],
        ];
        for (const [what, act] of attempts) {
          const e = await errorOf(act());
          expect([what, isS5InvalidPathError(e) || e.message]).toEqual([what, true]);
          expect(e.segment).toBe(name);
          expect(textOf(e)).not.toMatch(ABSENT_WORDS);
        }
        // No folder of that name is there, and asking for it says so, as for any other name.
        expect(textOf(await errorOf(w.cold().get(`home/f/${name}/x.txt`)))).toMatch(/does not exist/);
        expect(await w.cold().delete(`home/f/${name}/x.txt`)).toBe(false);
      }
      expect([w.net.uploads.length, w.net.sets.length]).toEqual([uploads, sets]);
    }, 60000);
  }

  test("(guard) whole emoji, other scripts, U+FEFF elsewhere or in short names, and \ufffd itself are ordinary", async () => {
    const names = ["Holiday 😀", "👨‍👩‍👧 family", "\ufeffshort", `n${MARKED}`, STORABLE, DAMAGED, "日本語 한국어", "😀".repeat(40)];
    for (const n of names) await w.cold().put(`home/g/${n}`, `1 ${n}`);
    for (const n of names) expect(await w.cold().get(`home/g/${n}`)).toBe(`1 ${n}`);
    expect(await namesOf(w.cold(), "home/g")).toEqual([...names].sort());
  });

  test("copyDirectory reports such a file and copies the others", async () => {
    const result = await new BatchOperations(w.cold()).copyDirectory("home/f", "home/copy", { onError: "continue" });
    expect(result).toMatchObject({ failed: 1, errors: [{ path: `home/f/${HALF}` }] });
    expect(isS5InvalidPathError(result.errors[0].error)).toBe(true);
    expect(await namesOf(w.cold(), "home/copy")).toEqual(["SUB", "a.txt"]);
  });
});

describe("no file is lost because names look the same", () => {
  test("two names cut in different emoji: both stay, through saves of the folder and until it is large", async () => {
    await edit(async (d) => { d.files.set(OTHER, await contentRef(w, "the other")); d.files.set(MARKED, await contentRef(w, "marked")); d.files.set(MARKED.slice(1), await contentRef(w, "not marked")); });
    const check = async () => {
      const c = w.cold();
      for (const [n, t] of [[HALF, "precious"], [OTHER, "the other"], [MARKED, "marked"], [MARKED.slice(1), "not marked"]]) expect(await c.get(`home/f/${n}`)).toBe(t);
    };
    await check();
    await w.cold().put("home/f/b.txt", "b");
    await check();
    await w.cold().put(`home/f/${OTHER}`, "the other");
    await check();
    await grow();
    const all = (await namesOf(w.cold(), "home/f")).filter((n) => n.startsWith("Holiday"));
    expect(all.length).toBe(2);
    expect(new Set(await Promise.all(all.map((n) => w.cold().get(`home/f/${n}`))))).toEqual(new Set(["precious", "the other"]));
    expect(await w.cold().get(`home/f/${MARKED}`)).toBe("marked");
    expect(await w.cold().get(`home/f/${MARKED.slice(1)}`)).toBe("not marked");
  });

  test("the folder becomes large: a file that really has the name keeps it, the other one gets a new name", async () => {
    await w.cold().put(`home/f/${STORABLE}`, "really called so");
    await grow();
    expect(await w.cold().get(`home/f/${STORABLE}`)).toBe("really called so");
    const other = (await namesOf(w.cold(), "home/f")).filter((n) => n.startsWith("Holiday") && n !== STORABLE);
    expect(other).toHaveLength(1);
    expect(await w.cold().get(`home/f/${other[0]}`)).toBe("precious");
  });

  test("the folder becomes large: two names of one and the same subfolder become one entry", async () => {
    await halfFolder();
    await w.cold().createDirectory("home/f", STORABLE);
    expect((await listAll(w.cold(), "home/f")).filter((e) => e.type === "directory").length).toBe(3); // SUB and both names
    await grow();
    expect((await listAll(w.cold(), "home/f")).filter((e) => e.type === "directory").map((e) => e.name).sort()).toEqual([STORABLE, "SUB"]);
    for (const name of [HALF, STORABLE]) expect(await w.cold().get(`home/f/${name}/x.txt`)).toBe("inside");
  });

  for (const [what, stored] of [["\\ufffd\\ufffd\\ufffd", DAMAGED], ["\\ufffd", STORABLE]]) {
    test(`the file was stored again as "…${what}": found by the name of the app, but not replaced or deleted by it`, async () => {
      await edit((d) => { d.files.set(stored, d.files.get(HALF)); d.files.delete(HALF); });
      for (const name of [HALF, OTHER]) {
        expect(await w.cold().get(`home/f/${name}`)).toBe("precious");
        expect(await w.cold().getMetadata(`home/f/${name}`)).toMatchObject({ type: "file", size: 8 });
        for (const act of [w.cold().put(`home/f/${name}`, "new"), w.cold().delete(`home/f/${name}`)]) {
          const e = await errorOf(act);
          expect(isS5InvalidPathError(e)).toBe(true);
          expect(textOf(e)).toMatch(/list\(\)/);
          expect(textOf(e)).not.toMatch(ABSENT_WORDS);
        }
      }
      // By the name list() gives, everything works.
      expect(await namesOf(w.cold(), "home/f")).toContain(stored);
      await w.cold().put(`home/f/${stored}`, "new");
      expect(await w.cold().get(`home/f/${HALF}`)).toBe("new");
      expect(await w.cold().delete(`home/f/${stored}`)).toBe(true);
      expect(await namesOf(w.cold(), "home/f")).toEqual(["SUB", "a.txt"]);
    });
  }

  test("a name an app got from list() of an earlier release: the same file, also for saving and deleting", async () => {
    await edit((d) => { d.files.set(MARKED, d.files.get("a.txt")); });
    for (const [old, now] of [[DAMAGED, HALF], [MARKED.slice(1), MARKED]]) {
      expect(await w.cold().getMetadata(`home/f/${old}`)).toMatchObject({ type: "file" });
      await w.cold().put(`home/f/${old}`, "new");
      expect(await w.cold().get(`home/f/${now}`)).toBe("new");
      const names = await namesOf(w.cold(), "home/f");
      expect(names).toContain(now);
      expect(names).not.toContain(old);
      expect(await w.cold().delete(`home/f/${old}`)).toBe(true);
      expect(await namesOf(w.cold(), "home/f")).not.toContain(now);
    }
    // Two files had this name in list(): nobody can tell which one is meant.
    await edit((d) => { for (const n of [HALF, OTHER]) d.files.set(n, fileRef(1)); });
    expect(isS5InvalidPathError(await errorOf(w.cold().delete(`home/f/${DAMAGED}`)))).toBe(true);
    expect((await namesOf(w.cold(), "home/f")).length).toBe(4);
  });

  test("in a large folder: found, and not replaced or deleted by a name that only looks the same", async () => {
    await grow();
    expect(await namesOf(w.cold(), "home/f")).toContain(STORABLE);
    for (const name of [HALF, OTHER]) expect(await w.cold().get(`home/f/${name}`)).toBe("precious");
    // "\ufffd" and "\ufffd\ufffd\ufffd" can both be real names, of different files.
    expect(await w.cold().get(`home/f/${DAMAGED}`)).toBeUndefined();
    await w.cold().put(`home/f/${DAMAGED}`, "another file");
    expect(await w.cold().get(`home/f/${STORABLE}`)).toBe("precious");
    for (const name of [HALF, OTHER]) {
      expect(isS5InvalidPathError(await errorOf(w.cold().put(`home/f/${name}`, "new")))).toBe(true);
      expect(isS5InvalidPathError(await errorOf(w.cold().delete(`home/f/${name}`)))).toBe(true);
    }
    expect(await w.cold().get(`home/f/${STORABLE}`)).toBe("precious");
    expect(await w.cold().delete(`home/f/${STORABLE}`)).toBe(true);
    expect(await w.cold().get(`home/f/${DAMAGED}`)).toBe("another file");
    expect(await w.cold().delete(`home/f/${DAMAGED}`)).toBe(true);
    expect(await w.cold().delete(`home/f/${HALF}`)).toBe(false);
  });
});

describe("N8: a folder whose name was changed when it was stored", () => {
  // Its address follows from the name it was created with. A save by the changed name was signed for
  // another address: reported as done, and not there.
  beforeEach(async () => {
    await halfFolder();
    await edit((d) => { d.dirs.set(DAMAGED, d.dirs.get(HALF)); d.dirs.delete(HALF); });
  });

  test("saving below the changed name is refused and writes no folder; reading works", async () => {
    expect(await w.cold().get(`home/f/${DAMAGED}/x.txt`)).toBe("inside");
    const sets = w.net.sets.length;
    for (const act of [
      () => w.cold().put(`home/f/${DAMAGED}/y.txt`, "y"),
      () => w.cold().put(`home/f/${DAMAGED}/deep/y.txt`, "y"),
      () => w.cold().delete(`home/f/${DAMAGED}/x.txt`),
      () => w.cold().createDirectory(`home/f/${DAMAGED}`, "sub"),
    ]) {
      const e = await errorOf(act());
      expect(textOf(e)).toMatch(/write access/);
      expect(textOf(e)).not.toMatch(ABSENT_WORDS);
      expect(textOf(e)).not.toMatch(/fs5:|write:/); // the address holds the key of the root
    }
    expect(w.net.sets.length).toBe(sets);
  });

  test("by the name the app gave it, saving works and arrives", async () => {
    await w.cold().put(`home/f/${HALF}/y.txt`, "y");
    expect(await namesOf(w.cold(), `home/f/${DAMAGED}`)).toEqual(["x.txt", "y.txt"]);
    expect(await w.cold().delete(`home/f/${HALF}/x.txt`)).toBe(true);
    expect(await namesOf(w.cold(), `home/f/${HALF}`)).toEqual(["y.txt"]);
  });

  test("in a folder that became large under beta.57, which dropped the addresses: found before and after the conversion", async () => {
    await splitLikeBeta57(w, "home/f");
    const check = async () => {
      for (const name of [DAMAGED, HALF]) expect(await w.cold().get(`home/f/${name}/x.txt`)).toBe("inside");
      expect(await w.cold().get("home/f/SUB/x.txt")).toBe("below");
    };
    await check();
    await w.cold().put("home/f/new.txt", "converts");
    expect(decodeS5((await bytesOf(w, "home/f")).slice(2))[0]).toBe("S5.pro/hamt2");
    await check();
    // A folder that really has such a name keeps its own address.
    await w.cold().put("home/g/Caf\ufffd\ufffd\ufffd/x.txt", "real");
    await w.cold().put("home/g/Caf\ufffd/x.txt", "another");
    await splitLikeBeta57(w, "home/g");
    await w.cold().put("home/g/new.txt", "converts");
    expect(await w.cold().get("home/g/Caf\ufffd\ufffd\ufffd/x.txt")).toBe("real");
    expect(await w.cold().get("home/g/Caf\ufffd/x.txt")).toBe("another");
  });

  test("the same for any folder that is linked from elsewhere", async () => {
    await w.fs.put("home/other/z.txt", "z");
    const other = new Uint8Array(Buffer.from((await keyOf(w.fs, "home/other")).slice(-64), "hex"));
    await edit((d) => { d.dirs.get("SUB").link.publicKey = other; });
    expect(await w.cold().get("home/f/SUB/z.txt")).toBe("z");
    const sets = w.net.sets.length;
    expect(textOf(await errorOf(w.cold().put("home/f/SUB/y.txt", "y")))).toMatch(/write access/);
    expect(w.net.sets.length).toBe(sets);
  });
});
