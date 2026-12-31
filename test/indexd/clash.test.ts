import { describe, expect, test } from "vitest";
import { DAY, HOUR, MINUTE, SEED, World, type Tab } from "./helpers/person.js";
void SEED;

/** Both store at the same moment; both are told "stored". */
const together = (w: World, ...tabs: Tab[]) => w.run(Promise.all(tabs.map((t) => t.s5.flush())));
async function two(w: World) {
  const L = w.device("laptop"), P = w.device("phone");
  const laptop = await L.open();
  await laptop.put("home/a.txt", "start");
  await laptop.flush();
  await w.pass(12 * MINUTE);
  const phone = await P.open();
  await phone.get("home/a.txt");
  await w.pass(HOUR);
  await w.run(laptop.fs.getMetadata("home"));
  await w.run(phone.fs.getMetadata("home"));
  laptop.events.length = phone.events.length = 0;
  return { L, P, laptop, phone };
}
const copyIn = async (t: Tab, dir = "home") => (await t.list(dir)).filter((n) => n.includes("(conflict"));

describe("clashes (D5.8)", () => {
  // T5.14
  test("the loser's changes are on both devices after its next upload", async () => {
    const w = new World();
    const { laptop, phone } = await two(w);
    await laptop.put("home/l.txt", "l");
    await phone.put("home/p.txt", "p");
    await together(w, laptop, phone);
    await w.pass(20 * MINUTE);
    const all = { "home/a.txt": "start", "home/l.txt": "l", "home/p.txt": "p" };
    for (const t of [laptop, phone]) expect(await t.tree()).toEqual(all);
    expect([...laptop.of("write-superseded"), ...phone.of("write-superseded")]).toMatchObject([{ path: "home" }]); // told once, to one of them
    expect([...laptop.of("conflict"), ...phone.of("conflict")]).toEqual([]);
  });

  test("three devices: it settles, and every file is there", async () => {
    const w = new World();
    const { laptop, phone } = await two(w);
    const tablet = await w.device("tablet").open();
    await tablet.list("home");
    for (let i = 0; i < 3; i++) {
      for (const [n, t] of [["l", laptop], ["p", phone], ["t", tablet]] as const) await t.put(`home/${n}${i}.txt`, `${n}${i}`);
      await together(w, laptop, phone, tablet);
    }
    await w.pass(HOUR);
    const tree = await laptop.tree();
    expect(Object.keys(tree)).toHaveLength(10);
    for (const t of [phone, tablet]) expect(await t.tree()).toEqual(tree);
  });

  // T5.35
  test("until the redo the folder shows this device's own changes, and a save in between is kept", async () => {
    for (const lateSave of [0, 1000, 10_000, 29_000, 31_000]) {
      const w = new World();
      const { laptop, phone } = await two(w);
      await laptop.put("home/l.txt", "l");
      await phone.put("home/p.txt", "p");
      await together(w, laptop, phone);
      for (const [t, own] of [[laptop, "l"], [phone, "p"]] as const) expect(await t.list("home")).toContain(`${own}.txt`);
      await w.pass(lateSave);
      await laptop.put("home/l2.txt", "l2");
      await phone.put("home/p2.txt", "p2");
      for (const [t, own] of [[laptop, "l"], [phone, "p"]] as const) expect(await t.list("home")).toEqual(expect.arrayContaining([`${own}.txt`, `${own}2.txt`]));
      await w.pass(40 * MINUTE);
      for (const t of [laptop, phone]) expect(await t.list("home")).toEqual(["a.txt", "l.txt", "l2.txt", "p.txt", "p2.txt"]);
    }
  });

  test("both have changed the same file: both texts, one copy, on both devices", async () => {
    const w = new World();
    const { laptop, phone } = await two(w);
    await laptop.put("home/a.txt", "laptop");
    await phone.put("home/a.txt", "phone");
    await together(w, laptop, phone);
    await w.pass(20 * MINUTE);
    const tree = await laptop.tree();
    expect(Object.values(tree).sort()).toEqual(["laptop", "phone"]);
    expect(await phone.tree()).toEqual(tree);
    expect([...laptop.of("conflict"), ...phone.of("conflict")]).toHaveLength(1);
  });

  // T5.15
  test("an upload that was included, looked at three days later: silence", async () => {
    const w = new World();
    const { L, laptop, phone } = await two(w);
    await laptop.put("home/a.txt", "laptop's");
    await laptop.flush();
    laptop.crash();
    for (let day = 0; day < 3; day++) {
      await w.pass(DAY);
      expect(await phone.get("home/a.txt")).toBeDefined();
      await phone.put("home/a.txt", `phone, day ${day}`);
      await phone.flush();
      await w.run(phone.s5.maintain({ budgetMs: HOUR }));
    }
    await w.pass(DAY);
    await w.run(phone.s5.maintain({ budgetMs: HOUR }));
    const sends = w.indexer.sends.length;
    const again = await L.open();
    await w.pass(20 * MINUTE);
    expect(await again.tree()).toEqual({ "home/a.txt": "phone, day 2" });
    expect([...again.of("conflict"), ...again.of("write-superseded")]).toEqual([]);
    expect(w.indexer.sends.length).toBe(sends);
  });

  // T5.36
  for (const often of [1, 4]) test(`an upload that lost, looked at only after cleanup elsewhere: nothing is lost (${often} saves a day)`, async () => {
    let checked = 0;
    for (let seed = 1; checked < 2 && seed < 60; seed++) {
      const w = new World();
      w.clock.seed(seed);
      const { L, laptop, phone } = await two(w);
      await laptop.put("home/a.txt", "laptop's");
      await laptop.put("home/added.txt", "added");
      await laptop.put("home/new/n.txt", "n");
      for (let i = 0; i < 6; i++) await phone.put("home/p.txt", "p"); // the higher revision wins
      await phone.put("home/pn/x.txt", "x"); // a new folder on both sides: both wait for the second look, so both store at once
      await together(w, laptop, phone);
      laptop.crash();
      await w.pass(MINUTE);
      if ((await phone.list("home")).includes("added.txt") || phone.of("write-superseded").length) continue; // this time the laptop did not lose
      checked++;
      for (let day = 0; day < 3; day++) {
        await w.pass(DAY);
        for (let i = 0; i < often; i++) await phone.put("home/p.txt", `p ${day}`);
        await phone.flush();
        await w.run(phone.s5.maintain({ budgetMs: HOUR }));
      }
      await w.pass(DAY);
      await w.run(phone.s5.maintain({ budgetMs: HOUR }));
      const again = await L.open();
      await w.pass(20 * MINUTE);
      const texts = Object.values(await again.tree());
      expect(texts).toEqual(expect.arrayContaining(["laptop's", "added", "n", "p 2"]));
      expect(await phone.tree()).toEqual(await again.tree());
      // With few saves the revision numbers still prove that the upload lost, and it is simply redone.
      // Otherwise it cannot be told: the stored text keeps the name, and this device's is beside it.
      if (often > 1) { expect(texts).toContain("start"); expect((await copyIn(again)).length).toBeGreaterThan(0); expect(again.of("conflict").length).toBeGreaterThan(0); }
      else expect(again.of("write-superseded").length + again.of("conflict").length).toBeGreaterThan(0);
    }
    expect(checked).toBe(2);
  }, 60_000);
});

describe("an upload whose fate cannot be told", () => {
  // Found by T5.27 (seeds 109524 and 110142, phrase 5).
  test("only what this device has uploaded itself is looked at, not what others had stored before", async () => {
    const w = new World();
    const { L, laptop, phone } = await two(w);
    await phone.put("home/theirs.txt", "the phone's");
    await phone.flush();
    L.online = false;
    await laptop.put("home/mine.txt", "the laptop's"); // on the version without theirs.txt
    L.online = true;
    await w.pass(3000);
    await laptop.flush();
    L.online = false; // before the upload is confirmed
    await w.pass(MINUTE);
    await phone.delete("home/theirs.txt");
    for (let day = 0; day < 4; day++) {
      for (let i = 0; i < 4; i++) await phone.put("home/p.txt", `p ${day} ${i}`);
      await phone.flush();
      await w.pass(DAY);
      await w.run(phone.s5.maintain({ budgetMs: HOUR }));
    }
    await laptop.put("home/a.txt", "changed offline");
    L.online = true;
    await w.pass(20 * MINUTE);
    expect(laptop.s5.status().waiting.folders).toBe(0);
    expect(laptop.of("conflict")).toEqual([]);
    expect(await laptop.tree()).toEqual({ "home/a.txt": "changed offline", "home/mine.txt": "the laptop's", "home/p.txt": "p 3 3" });
    expect(await phone.tree()).toEqual(await laptop.tree());
  });
});

/** Found by T5.27 (seeds 109524, 112665, 113520 and 114912, phrase 5). */
describe("the other device's text, kept as a second copy, and then replaced there and cleaned up", () => {
  for (const offline of [false, true]) test(offline ? "never fetched: only this copy is given up" : "fetched at once, so it stays", async () => {
    const w = new World();
    const { L, laptop, phone } = await two(w);
    L.online = false;
    await laptop.put("home/a.txt", "laptop 1");
    await phone.put("home/a.txt", "phone 1");
    await phone.flush();
    await w.pass(3000);
    L.online = true;
    await w.pass(2 * MINUTE);
    expect(laptop.of("conflict")).toHaveLength(1);
    if (offline) L.online = false;
    await laptop.put("home/a.txt", "laptop 2"); // without having read "phone 1"
    await laptop.put("home/b.txt", "b");
    const copy = laptop.of("conflict")[1];
    expect(copy.copyPath).toBeDefined();
    if (!offline) await w.pass(10_000);
    L.online = false;
    await phone.put("home/a.txt", "phone 2");
    for (let day = 0; day < 4; day++) {
      await phone.put("home/p.txt", `p ${day}`);
      await phone.flush();
      await w.pass(DAY);
      await w.run(phone.s5.maintain({ budgetMs: HOUR }));
    }
    L.online = true;
    await w.pass(20 * MINUTE);
    expect(laptop.s5.status().blocked).toBeUndefined();
    expect(laptop.s5.status().waiting.folders).toBe(0);
    const tree = await laptop.tree();
    expect(Object.values(tree)).toEqual(expect.arrayContaining(["laptop 1", "laptop 2", "phone 2", "b", "p 3"]));
    expect(Object.values(tree).includes("phone 1")).toBe(!offline);
    expect(await phone.tree()).toEqual(tree);
  });
});

// T5.32
describe("the first save after a conflict (R6-2)", () => {
  async function conflict(w: World, opts?: object) {
    const { L, laptop, phone } = await two(w);
    L.online = false;
    await laptop.put("home/a.txt", "laptop 1", opts);
    await phone.put("home/a.txt", "phone", opts);
    await phone.flush();
    await w.pass(3000);
    L.online = true;
    await w.pass(2 * MINUTE);
    expect(laptop.of("conflict")).toHaveLength(1);
    return { L, laptop, phone };
  }
  for (const [name, opts] of [["plain", undefined], ["encrypted", { encryption: { algorithm: "xchacha20-poly1305" } }]] as const) {
    test(`an app that saves on without reading: the other text gets a copy too, once (${name})`, async () => {
      const w = new World();
      const { laptop } = await conflict(w, opts);
      for (let i = 2; i < 12; i++) await laptop.put("home/a.txt", `laptop ${i}`, opts);
      const texts = Object.values(await laptop.tree());
      expect(texts.sort()).toEqual(["laptop 1", "laptop 11", "phone"]);
      expect(laptop.of("conflict")).toHaveLength(2);
      await laptop.flush();
      await w.pass(3000);
      expect(Object.values(await (await w.device("tablet").open()).tree()).sort()).toEqual(["laptop 1", "laptop 11", "phone"]);
    });
  }
  test("a tab that has read it replaces it; another tab that has not, does not; also after a reopening", async () => {
    const w = new World();
    const { L, laptop } = await conflict(w);
    expect(await laptop.get("home/a.txt")).toBe("phone");
    const second = await L.open();
    await w.pass(MINUTE);
    await second.put("home/a.txt", "second tab");
    expect(Object.values(await second.tree()).sort()).toEqual(["laptop 1", "phone", "second tab"]);

    const w2 = new World();
    const c = await conflict(w2);
    expect(await c.laptop.get("home/a.txt")).toBe("phone");
    await w2.pass(10);
    await c.laptop.put("home/a.txt", "merged");
    expect(Object.values(await c.laptop.tree()).sort()).toEqual(["laptop 1", "merged"]);
  });
  test("a conflict that nobody was told about is told at the next opening, once (OD7)", async () => {
    const w = new World();
    const { L, laptop, phone } = await two(w);
    L.online = false;
    await laptop.put("home/a.txt", "laptop");
    await laptop.close();
    await phone.put("home/a.txt", "phone");
    await phone.flush();
    await w.pass(HOUR);
    L.online = true;
    // Opened by an app that listens a little later.
    const r = await L.connect();
    if (r.status !== "connected") throw new Error();
    await w.pass(MINUTE);
    const events: any[] = [];
    r.s5.on("status", (e) => void (e.type === "conflict" && events.push(e)));
    await w.pass(1000);
    expect(events).toHaveLength(1);
    await w.run(r.s5.close());
    const again = await L.open();
    await w.pass(MINUTE);
    expect(again.of("conflict")).toEqual([]);
  });
});

describe("crashes while records are stored (D5.6)", () => {
  // T5.16
  test("before and after every pin: everything is stored once, and there is no copy of the device's own text", async () => {
    for (let at = 1; at <= 6; at++) for (const when of ["before", "after"] as const) for (const saveAgain of [false, true]) {
      const w = new World();
      const { L, laptop, phone } = await two(w);
      await laptop.put("home/a.txt", "laptop");
      await laptop.put("home/n/b.txt", "b");
      let pins = 0;
      w.indexer.hook = ({ actor, op, when: now }) => { if (actor === "laptop" && op === "pin" && now === when && ++pins === at) { w.indexer.hook = undefined; laptop.crash(); return new Promise<void>(() => {}); } };
      void laptop.s5.flush().catch(() => {});
      await w.pass(20_000);
      w.indexer.hook = undefined;
      if (pins < at) laptop.crash();
      if (saveAgain) L.online = false; // so that it saves before it knows what has arrived
      const again = await L.open();
      if (saveAgain) await again.put("home/a.txt", "again");
      L.online = true;
      await w.pass(40 * MINUTE);
      const expected = { "home/a.txt": saveAgain ? "again" : "laptop", "home/n/b.txt": "b" };
      expect([at, when, saveAgain, await again.tree()]).toEqual([at, when, saveAgain, expected]);
      expect(await phone.tree()).toEqual(expected);
      expect(again.of("conflict")).toEqual([]);
      expect(again.of("write-superseded")).toEqual([]);
    }
  }, 60_000);
});
