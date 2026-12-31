import { describe, expect, test } from "vitest";
import { DAY, HOUR, MINUTE, World } from "./helpers/person.js";
import { failure } from "./helpers/core.js";

describe("a device with the whole module", () => {
  test("first approval, save, flush, and another device reads it", async () => {
    const w = new World();
    const laptop = await w.device("laptop").open();
    await laptop.put("home/notes/a.txt", "hello");
    expect(await laptop.get("home/notes/a.txt")).toBe("hello");
    expect(laptop.s5.status().waiting.files).toBe(1);
    await laptop.flush();
    expect(laptop.s5.status().waiting).toMatchObject({ files: 0, folders: 0, bytes: 0 });
    await w.pass(3000);
    const phone = await w.device("phone").open();
    expect(await phone.get("home/notes/a.txt")).toBe("hello");
    expect(await phone.tree()).toEqual({ "home/notes/a.txt": "hello" });
  });

  // T4.4
  test("one write after the other, on two devices: both files on both", async () => {
    const w = new World();
    const laptop = await w.device("laptop").open(), phone = await w.device("phone").open();
    await laptop.put("home/a.txt", "a");
    await laptop.flush();
    await w.pass(3000);
    await phone.put("home/b.txt", "b");
    await phone.flush();
    await w.pass(3000);
    for (const t of [laptop, phone]) expect(await t.tree()).toEqual({ "home/a.txt": "a", "home/b.txt": "b" });
  });

  // T5.6, D5.13
  test("offline since Monday", async () => {
    const w = new World();
    const L = w.device("laptop");
    const laptop = await L.open(), phone = await w.device("phone").open();
    await laptop.put("home/notes/a.txt", "start");
    await laptop.flush();
    await w.pass(11 * MINUTE);
    expect(await phone.get("home/notes/a.txt")).toBe("start");
    laptop.events.length = phone.events.length = 0;
    L.online = false;
    await laptop.put("home/notes/a.txt", "Monday");
    await laptop.put("home/notes/b.txt", "b");
    await w.pass(DAY);
    expect(laptop.s5.status()).toMatchObject({ online: false, waiting: { files: 2 }, blocked: { reason: "offline" } });
    await phone.put("home/notes/a.txt", "Tuesday");
    await phone.put("home/notes/c.txt", "c");
    await w.pass(MINUTE + 30_000);
    expect(phone.of("uploaded")).toHaveLength(1);
    await w.pass(DAY);
    const before = w.indexer.sends.length;
    L.online = true;
    await w.pass(2 * MINUTE);
    const copy = (await laptop.list("home/notes")).find((n) => n.includes("conflict"))!;
    expect(copy).toMatch(/^a \(conflict \d{4}-\d\d-\d\d [0-9a-f]{4}\)\.txt$/);
    const expected = { "home/notes/a.txt": "Tuesday", "home/notes/b.txt": "b", "home/notes/c.txt": "c", [`home/notes/${copy}`]: "Monday" };
    expect(await laptop.tree()).toEqual(expected);
    expect(laptop.of("conflict")).toEqual([{ type: "conflict", path: "home/notes/a.txt", copyPath: `home/notes/${copy}` }]);
    expect(laptop.of("folders-changed").flatMap((e) => e.paths)).toContain("home/notes");
    expect(laptop.of("uploaded")).toHaveLength(1);
    expect(w.indexer.sends.length).toBe(before + 1); // nothing went up for the version that was refused
    await w.pass(3000);
    expect(await phone.tree()).toEqual(expected);
    expect(phone.of("folders-changed").flatMap((e) => e.paths)).toContain("home/notes");
    expect(phone.of("conflict")).toEqual([]);
  });

  // T5.5
  test("the upload rule by the clock", async () => {
    const count = async (every: number, options = {}, act?: (w: World, i: number, t: any) => void) => {
      const w = new World();
      const D = w.device("laptop", options);
      const t = await D.open();
      await w.pass(HOUR); // the root folder is up
      const before = w.indexer.sends.length;
      for (let at = 0, i = 0; at < HOUR; at += every, i++) { await t.put("home/a.txt", `version ${i}`); act?.(w, i, D); await w.pass(every - (w.clock.time % 1)); }
      return w.indexer.sends.length - before;
    };
    // Without a break: every 5 minutes. With breaks: a few at once, then every 5 minutes as well.
    expect(await count(10_000)).toBeLessThanOrEqual(13);
    expect(await count(10_000)).toBeGreaterThanOrEqual(11);
    for (const every of [30_000, 2 * MINUTE, 4 * MINUTE]) expect(await count(every)).toBeLessThanOrEqual(12 + 6);
    expect(await count(MINUTE, {}, (_w, _i, d) => d.surroundings.hide())).toBeLessThanOrEqual(12 + 6);
    expect(await count(2 * MINUTE, { upload: { everyMs: 30 * MINUTE } })).toBeLessThanOrEqual(2 + 6);
    for (const upload of [{ everyMs: 4 * MINUTE }, { meteredEveryMs: 4 * MINUTE }]) expect(await failure(new World().device("x", { upload }).open())).toBeInstanceOf(RangeError);
  });
});
