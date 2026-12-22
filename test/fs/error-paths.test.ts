/**
 * Phase A (V5): the path in a load error is the path the app used, so `repairDirectory(err.path)`
 * works for every name. It used to be parsed as a URL: `home/my%20notes`, and for `what?` or
 * `a#b` even the path of a DIFFERENT folder.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { isS5DirectoryLoadError } from "../../src/fs/errors.js";
import { World, blobOf, boot, errorOf, keyOf } from "./helpers/portal-net.js";

const NAMES = ["my notes", "Übung", "what?", "a#b", "100%", "a%20b", "plain"];

describe("Phase A: err.path is the real path", () => {
  let w: World;
  beforeEach(async () => {
    w = await boot();
  });

  const lose = async (path: string) => w.net.missing.add(await blobOf(w, path));

  for (const name of NAMES) {
    test(`TA.1 / TA.2 "${name}": err.path is the name used, and repairDirectory(err.path) repairs it`, async () => {
      const path = `home/${name}`;
      await w.fs.put(`${path}/x.txt`, "x");
      await lose(path);

      for (const call of [
        () => w.cold().get(`${path}/x.txt`),
        () => w.cold().get(`${path}/deeper/y.txt`),
        () => w.cold().put(`${path}/z.txt`, "z"),
      ]) {
        const err = await errorOf(call());
        expect(isS5DirectoryLoadError(err)).toBe(true);
        expect(err.path).toBe(path);
      }

      const result = await w.cold().repairDirectory(path);
      expect(result).toMatchObject({ repaired: true, path });
      await w.cold().put(`${path}/z.txt`, "z");
      expect(await w.cold().get(`${path}/z.txt`)).toBe("z");
    });
  }

  test("TA.3 the folder a#b is lost: the error never names its neighbour a, and a is never touched", async () => {
    await w.fs.put("home/a/keep.txt", "keep");
    await w.fs.put("home/a#b/x.txt", "x");
    await lose("home/a#b");
    const keyA = await keyOf(w.fs, "home/a");
    const before = w.net.registry.get(keyA);

    const err = await errorOf(w.cold().get("home/a#b/x.txt"));
    expect(err.path).toBe("home/a#b");
    expect(await w.cold().repairDirectory(err.path)).toMatchObject({ repaired: true });
    expect(w.net.registry.get(keyA)).toBe(before);
    expect(await w.cold().get("home/a/keep.txt")).toBe("keep");
  });

  test("TA.4 (guard) the root is still reported as an empty path and can be repaired by it", async () => {
    await w.fs.put("home/x.txt", "x");
    await lose("");
    const err = await errorOf(w.cold().get("home/x.txt"));
    expect(err.path).toBe("");
    expect(await w.cold().repairDirectory(err.path)).toMatchObject({ repaired: true, relinked: ["home", "archive"] });
    expect(await w.cold().get("home/x.txt")).toBe("x");
  });
});
