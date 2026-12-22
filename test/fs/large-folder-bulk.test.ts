/**
 * T3.8: the bulk functions finish on a large folder and are complete. Up to beta.57 they never
 * ended, because a listing always started again with the first entry.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { DirectoryWalker } from "../../src/fs/utils/walker.js";
import { BatchOperations } from "../../src/fs/utils/batch.js";
import { World, boot, namesOf } from "./helpers/portal-net.js";
import { makeLarge } from "./helpers/old-folder.js";

describe("T3.8 walk, count, copy and delete on 1,000 entries and more", () => {
  let w: World;
  beforeEach(async () => {
    w = await boot();
    await makeLarge(w, "home/big", async () => {
      await w.fs.put("home/big/sub/x.txt", "x");
      await w.fs.put("home/big/sub/deeper/y.txt", "y");
    });
    await w.fs.put("home/big/one-more.txt", "1");
  });

  test("walk and count: each entry once", async () => {
    const seen: string[] = [];
    for await (const e of new DirectoryWalker(w.cold(), "home").walk()) {
      if (seen.push(e.path) > 5000) throw new Error("the walk does not end");
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe(1001 + 1 + 3); // big's entries, big itself, x.txt + deeper + y.txt
    expect(await new DirectoryWalker(w.cold(), "home").count()).toMatchObject({ files: 1002, directories: 3 });
  }, 60000);

  test("copyDirectory: everything arrives, also what lies in subfolders", async () => {
    let n = 0;
    const onProgress = () => {
      if (++n > 5000) throw new Error("the copy does not end");
    };
    const result = await new BatchOperations(w.cold()).copyDirectory("home/big", "home/copy", { onProgress });
    expect(result).toMatchObject({ failed: 0, errors: [] });
    expect(await namesOf(w.cold(), "home/copy")).toEqual(await namesOf(w.cold(), "home/big"));
    expect(await w.cold().get("home/copy/sub/deeper/y.txt")).toBe("y");
    expect(await w.cold().get("home/copy/p17.txt")).toBe("planted");
  }, 120000);

  test("deleteDirectory: everything is gone", async () => {
    const walk = DirectoryWalker.prototype.walk;
    let n = 0;
    DirectoryWalker.prototype.walk = async function* (o) {
      for await (const e of walk.call(this, o)) {
        if (++n > 5000) throw new Error("the deletion does not end");
        yield e;
      }
    };
    try {
      expect(await new BatchOperations(w.cold()).deleteDirectory("home/big")).toMatchObject({ failed: 0, errors: [] });
    } finally {
      DirectoryWalker.prototype.walk = walk;
    }
    expect(await namesOf(w.cold(), "home")).toEqual([]);
  }, 120000);
});
