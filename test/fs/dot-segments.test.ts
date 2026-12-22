/**
 * Phase C (F11): `.` and `..` are ordinary names, never directions. `home/..` used to reach the
 * ROOT folder: `put('home/../x.txt')` wrote into it, `delete('home/../archive')` removed `archive`.
 *
 * Nothing new can be created under such a name. What beta.57 did create under one (`home/./x.txt`
 * makes a real folder called ".") stays readable and deletable (advance review, AA-9).
 */
import { beforeEach, describe, expect, test } from "vitest";
import { ABSENT_WORDS, World, boot, errorOf, keyOf, listAll, namesOf, textOf } from "./helpers/portal-net.js";

describe("Phase C: '.' and '..' never lead anywhere else", () => {
  let w: World;
  beforeEach(async () => {
    w = await boot();
    await w.fs.put("home/a/keep.txt", "keep");
  });

  const untouched = async (act: () => Promise<void>) => {
    const before = new Map(w.net.registry);
    await act();
    expect(new Map(w.net.registry)).toEqual(before);
    expect(await namesOf(w.cold(), "")).toEqual(["archive", "home"]);
  };

  for (const p of ["home/..", "home/../home", "home/.", "home/./a", "home/a/..", "home/a/../a"]) {
    test(`TC.1 "${p}": saving is refused, deleting removes nothing, reading finds nothing`, () =>
      untouched(async () => {
        for (const [what, save] of Object.entries({
          put: () => w.cold().put(`${p}/x.txt`, "x"),
          "put with subfolders": () => w.cold().put(`${p}/new/x.txt`, "x"),
        })) {
          const err = await errorOf(save());
          expect(err.code, what).toBe("S5_INVALID_PATH");
          expect(err.retryable, what).toBe(false);
          expect(textOf(err), what).not.toMatch(ABSENT_WORDS); // TC.3
          expect(textOf(err), what).not.toMatch(/write:|fs5:/);
        }
        expect(await w.cold().delete(`${p}/archive`)).toBe(false);
        expect(await w.cold().delete(`${p}/home`)).toBe(false);
        expect(await w.cold().delete(p)).toBe(false);
        for (const read of [
          () => w.cold().get(`${p}/keep.txt`),
          () => w.cold().get(`${p}/home/a/keep.txt`),
          () => listAll(w.cold(), p),
          () => w.cold().getPublicDirectoryKey(p),
          () => w.cold().createDirectory(p, "new"),
          () => w.cold().createFile(p, "new.txt", { ts: 1, data: "x" }),
        ]) {
          expect((await errorOf(read())).code).toBe("S5_PATH_NOT_FOUND");
        }
        expect(await w.cold().repairDirectory(p)).toMatchObject({ repaired: false, reason: "absent" });
      }));
  }

  test("TC.1 as the NAME of something new: refused", () =>
    untouched(async () => {
      for (const name of [".", ".."]) {
        for (const save of [
          () => w.cold().createDirectory("home", name),
          () => w.cold().createFile("home", name, { ts: 1, data: "x" }),
          () => w.cold().put(`home/${name}`, "x"),
        ]) {
          expect((await errorOf(save())).code).toBe("S5_INVALID_PATH");
        }
      }
    }));

  test("TC.2 (guard) other names with dots, and encoded or interrupted dots, are ordinary names", async () => {
    // The last three also reached the root: a URL parser reads them as "..".
    const names = ["...", "..a", "a..", ".hidden", "a.b", "%2e%2e", ".%2E", ".\t."];
    for (const name of names) {
      await w.fs.put(`home/${name}/${name}`, name);
      expect(await w.cold().get(`home/${name}/${name}`)).toBe(name);
    }
    expect(await namesOf(w.cold(), "home")).toEqual([...names, "a"].sort());
    expect(await namesOf(w.cold(), "")).toEqual(["archive", "home"]);
  });

  test("TC.4 a folder called '.' or '..' that beta.57 made can be read, saved to and deleted", async () => {
    for (const name of [".", ".."]) {
      const uri = await (w.fs as any)._preprocessLocalPath("home/a");
      const res = await (w.fs as any).runTransactionOnDirectory(uri, async (d: any, key: Uint8Array) => {
        d.dirs.set(name, await (w.fs as any)._createDirectory(name, key));
        return d;
      });
      res.unwrap();
      await w.cold().put(`home/a/${name}/x.txt`, `in ${name}`);
      expect(await w.cold().get(`home/a/${name}/x.txt`)).toBe(`in ${name}`);
      expect(await namesOf(w.cold(), `home/a/${name}`)).toEqual(["x.txt"]);
      expect(await w.cold().delete(`home/a/${name}/x.txt`)).toBe(true);
      expect(await w.cold().delete(`home/a/${name}`)).toBe(true);
    }
    expect(await namesOf(w.cold(), "home/a")).toEqual(["keep.txt"]);
  });

  test("TC.5 (guard) the address of the root works with and without a slash at its end", async () => {
    const root = await (w.fs as any)._buildRootWriteURI();
    for (const uri of [root, `${root}/`]) {
      const ks = await (w.cold() as any).getKeySet(uri);
      expect(Buffer.from(ks.publicKey).toString("hex")).toBe(await keyOf(w.fs, ""));
    }
  });
});

describe("TC.6 '.' or '..' further up in the path", () => {
  for (const path of ["home/new/../x.txt", "home/new/./deep/x.txt", "home/../new/x.txt"]) {
    test(`put("${path}"): refused before anything is uploaded or created`, async () => {
      const w = await boot();
      const [uploads, sets] = [w.net.uploads.length, w.net.sets.length];
      const err = await errorOf(w.cold().put(path, "x"));
      expect(err).toMatchObject({ code: "S5_INVALID_PATH", retryable: false });
      expect(w.net.uploads.length).toBe(uploads);
      expect(w.net.sets.length).toBe(sets);
      expect(await w.cold().getMetadata("home/new")).toBeUndefined();
    });
  }
});
