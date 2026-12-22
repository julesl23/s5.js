/**
 * Phase B (V4): `delete()` answers for the attempt that was stored. When a save is refused because
 * another tab was first, the change runs again on the newer folder; the answer used to be the one
 * of the FIRST attempt.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { World, boot, hex, keyOf, namesOf } from "./helpers/portal-net.js";

describe("Phase B: the answer of delete()", () => {
  let w: World;
  beforeEach(async () => {
    w = await boot();
  });

  /** Let another tab act once, just before this tab's save to `path` is judged. */
  async function anotherTabFirst(path: string, act: () => Promise<unknown>) {
    const key = await keyOf(w.fs, path);
    w.net.beforeSet = async (entry) => {
      if (hex(entry.pk) !== key) return;
      w.net.beforeSet = undefined;
      await act();
    };
  }

  test("TB.1 another tab filled the folder meanwhile: false, folder and file are there", async () => {
    await w.fs.createDirectory("home", "trips");
    await anotherTabFirst("home", async () => {
      await w.cold().put("home/trips/rome.txt", "rome");
      await w.cold().put("home/other.txt", "x"); // moves home itself, so that our save is refused
    });
    expect(await w.fs.delete("home/trips")).toBe(false);
    expect(await w.cold().get("home/trips/rome.txt")).toBe("rome");
  });

  test("TB.2 another tab had already removed the file: false", async () => {
    await w.fs.put("home/a.txt", "a");
    await anotherTabFirst("home", () => w.cold().delete("home/a.txt"));
    expect(await w.fs.delete("home/a.txt")).toBe(false);
    expect(await namesOf(w.cold(), "home")).toEqual([]);
  });

  test("TB.6 another tab removed the file AND its folder: false (the second attempt never gets to run)", async () => {
    await w.fs.put("home/t/a.txt", "a");
    await anotherTabFirst("home/t", async () => {
      await w.cold().delete("home/t/a.txt");
      await w.cold().delete("home/t");
    });
    expect(await w.fs.delete("home/t/a.txt")).toBe(false);
    expect(await namesOf(w.cold(), "home")).toEqual([]);
  });

  test("TB.4 (guard) refused once for another reason, removed by the second attempt: true, and gone", async () => {
    await w.fs.put("home/a.txt", "a");
    await anotherTabFirst("home", () => w.cold().put("home/b.txt", "b"));
    expect(await w.fs.delete("home/a.txt")).toBe(true);
    expect(await namesOf(w.cold(), "home")).toEqual(["b.txt"]);
  });

  test("TB.5 (guard) createDirectory after a refused attempt returns the link that was stored", async () => {
    await anotherTabFirst("home", () => w.cold().put("home/b.txt", "b"));
    const ref = await w.fs.createDirectory("home", "sub");
    const stored = (await (w.cold() as any)._loadDirectory("home")).dirs.get("sub");
    expect(hex(ref.link.publicKey!)).toBe(hex(stored.link.publicKey));
    expect(await namesOf(w.cold(), "home")).toEqual(["b.txt", "sub"]);
  });
});
