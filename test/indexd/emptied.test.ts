import { describe, expect, test } from "vitest";
import { isS5IndexdAccountEmptiedError, isS5IndexdApprovalError, isS5IndexdWaitingChangesError } from "../../src/indexd/errors.js";
import { decodeRecord } from "../../src/indexd/records.js";
import { failure } from "./helpers/core.js";
import { APP, DAY, HOUR, MINUTE, World, type Tab } from "./helpers/person.js";

const sendsOf = (w: World, actor: string) => w.indexer.sends.filter((s) => s.actor === actor).length;
async function start(w: World) {
  const L = w.device("laptop"), P = w.device("phone");
  const laptop = await L.open();
  await laptop.put("home/n/a.txt", "a");
  await laptop.put("home/n/b.txt", "b");
  await laptop.flush();
  await w.pass(12 * MINUTE);
  const phone = await P.open();
  await phone.put("home/only-phone.txt", "p");
  await phone.flush();
  await w.pass(3000);
  await laptop.tree();
  await laptop.delete("home/only-phone.txt");
  await phone.put("home/never-read-here.txt", "x");
  await laptop.flush();
  await phone.flush();
  await w.pass(12 * MINUTE);
  await laptop.list("home");
  laptop.events.length = phone.events.length = 0;
  return { L, P, laptop, phone };
}
const approve = async (w: World, t: Tab) => { const r = await w.run(t.s5.requestApproval()); await w.run(r.approved()); };
const compactAll = (w: World, t: Tab) => w.run(t.s5.maintain({ budgetMs: HOUR }));

describe("the approval is withdrawn (D5.9)", () => {
  // Found live: an open connection was refused with a text nobody knew, the app was told "refused, no reason
  // given", and signing out would have removed the last copies. A new connection gives a clear answer.
  test.each(["401 Unauthorized: some other text", "403 Forbidden: some other text"])("recognised whatever the refusal says: %s", async (refusal) => {
    const w = new World();
    const { laptop } = await start(w);
    w.indexer.refusal = refusal;
    w.indexer.withdraw(w.user, APP.id);
    await laptop.put("home/n/c.txt", "c");
    await w.pass(4 * MINUTE);
    expect(laptop.of("upload-blocked")).toMatchObject([{ reason: "approval-withdrawn", filesNotUploaded: 1 }]);
    const e = await w.run(failure(laptop.s5.flush()));
    expect(isS5IndexdApprovalError(e) && e.reason).toBe("withdrawn");
    await laptop.delete("home/n/c.txt");
    expect(isS5IndexdWaitingChangesError(await w.run(failure(laptop.s5.signOut())))).toBe(true);
    const early = await w.run(failure(w.run(laptop.s5.requestApproval()).then((r) => r.approved())));
    expect(isS5IndexdApprovalError(early) && early.reason).toBe("removal-in-progress");
    await w.pass(20 * MINUTE);
    await approve(w, laptop);
    expect(laptop.s5.status().blocked?.reason).toBe("account-emptied");
  });

  // T5.22
  test("saves go on, nothing is removed, and after a new approval nothing goes up by itself", async () => {
    const w = new World();
    const { L, laptop } = await start(w);
    w.indexer.withdraw(w.user, APP.id);
    await laptop.put("home/n/c.txt", "c");
    await w.pass(4 * MINUTE);
    expect(laptop.of("upload-blocked")).toMatchObject([{ reason: "approval-withdrawn", filesNotUploaded: 1 }]);
    expect((laptop.of("upload-blocked")[0] as any).filesHere).toBe(3);
    const e = await w.run(failure(laptop.s5.flush()));
    expect(isS5IndexdApprovalError(e) && e.reason).toBe("withdrawn");
    await laptop.close();
    // Reloaded: opens from the device, and the reason is there at once.
    const again = await L.open();
    await w.pass(1000);
    expect(again.s5.status().blocked?.reason).toBe("approval-withdrawn");
    expect(await again.get("home/n/a.txt")).toBe("a");
    expect(isS5IndexdWaitingChangesError(await w.run(failure(again.s5.signOut())))).toBe(true);
    // Too early.
    const early = await w.run(again.s5.requestApproval());
    const refused = await w.run(failure(early.approved()));
    expect(isS5IndexdApprovalError(refused) && refused.reason).toBe("removal-in-progress");
    await w.pass(20 * MINUTE);
    again.events.length = 0;
    const before = sendsOf(w, "laptop");
    await approve(w, again);
    await w.pass(DAY);
    expect(sendsOf(w, "laptop")).toBe(before);
    expect(again.of("upload-blocked").at(-1)).toMatchObject({ reason: "account-emptied", filesHere: 3, filesGone: 1 });
    expect(isS5IndexdAccountEmptiedError(await w.run(failure(again.s5.flush())))).toBe(true);
    await again.close();
    const third = await L.open();
    await w.pass(DAY);
    expect(third.s5.status().blocked?.reason).toBe("account-emptied");
    expect(sendsOf(w, "laptop")).toBe(before);
    expect(await third.get("home/n/a.txt")).toBe("a");
    expect(await w.run(third.s5.maintain())).toMatchObject({ deletedObjects: 0 });
  });

  test("a wrong clock, and a refusal without a reason: nothing is said to be gone", async () => {
    const w = new World();
    const { L, laptop } = await start(w);
    L.surroundings.clockSkew = -10 * MINUTE;
    await laptop.put("home/n/c.txt", "c");
    await w.pass(20 * MINUTE);
    expect(laptop.of("upload-blocked")).toMatchObject([{ reason: "clock" }]);
    expect(laptop.of("upload-blocked")[0]).not.toHaveProperty("filesGone");
    L.surroundings.clockSkew = 0;
    await w.pass(30 * MINUTE);
    expect(laptop.s5.status()).toMatchObject({ waiting: { files: 0 } });
    expect(laptop.s5.status().blocked).toBeUndefined();
    w.indexer.hook = () => { throw new Error("app client error: indexd responded with an error: 401 Unauthorized: something new"); };
    await laptop.put("home/n/d.txt", "d");
    await w.pass(20 * MINUTE);
    expect(laptop.of("upload-blocked").at(-1)).toMatchObject({ reason: "access-refused" });
    w.indexer.hook = undefined;
    await laptop.flush();
    expect(laptop.s5.status().waiting.files).toBe(0);
  });
});

describe("emptied without this device being refused (R6-4)", () => {
  // T5.28
  for (const phoneStores of [false, true]) {
    test(`offline while the approval was withdrawn and given again${phoneStores ? ", and the phone has stored new folders" : ""}`, async () => {
      const w = new World();
      const { L, laptop, phone } = await start(w);
      L.online = false;
      await laptop.put("home/n/c.txt", "c");
      w.indexer.withdraw(w.user, APP.id);
      await w.pass(30 * MINUTE);
      await approve(w, phone);
      if (phoneStores) {
        await w.run(phone.s5.resolveEmptiedAccount("upload"));
        await phone.put("home/n/from-phone.txt", "fp");
        await phone.flush();
      }
      await w.pass(HOUR);
      const before = sendsOf(w, "laptop");
      L.online = true;
      await w.pass(HOUR);
      expect(sendsOf(w, "laptop")).toBe(before);
      expect(laptop.of("upload-blocked").at(-1)?.reason).toBe("account-emptied");
      expect(await laptop.get("home/n/a.txt")).toBe("a");
      expect(await laptop.list("home/n")).toEqual(["a.txt", "b.txt", "c.txt"]); // still what this device has
    });
  }

  test("while this device is uploading (R6-12)", async () => {
    const w = new World();
    const { laptop } = await start(w);
    let done = false;
    await laptop.put("home/n/c.txt", "c");
    w.indexer.hook = async ({ actor, op, when }) => {
      if (done || actor !== "laptop" || op !== "send" || when !== "after") return;
      done = true;
      w.indexer.withdraw(w.user, APP.id);
      await w.clock.sleep(15 * MINUTE - (w.clock.time % MINUTE));
      const [a] = w.indexer.accounts.values();
      void a;
      w.indexer.open("x", w.user, laptopKey);
    };
    const laptopKey = [...w.indexer.accounts.keys()][0];
    const e = await w.run(failure(laptop.s5.flush()));
    expect(e).toBeDefined();
    await w.pass(2 * HOUR);
    const records = [...w.indexer.accounts.values()].flatMap((a) => [...a.objects.values()]).filter((o) => decodeRecord(o.metadata).kind === "registry");
    expect(records).toHaveLength(0);
    expect(laptop.s5.status().blocked?.reason).toBe("account-emptied");
  });

  test("approved with another Sia account", async () => {
    const w = new World();
    const { L, laptop } = await start(w);
    w.indexer.withdraw(w.user, APP.id);
    await laptop.put("home/n/c.txt", "c");
    await w.pass(2 * MINUTE);
    L.user = w.indexer.user("anna's second account");
    const before = sendsOf(w, "laptop");
    await approve(w, laptop);
    await w.pass(HOUR);
    expect(laptop.of("upload-blocked").at(-1)?.reason).toBe("account-emptied");
    expect(sendsOf(w, "laptop")).toBe(before);
    expect(await w.run(laptop.s5.resolveEmptiedAccount("upload"))).toEqual(["home/never-read-here.txt"]);
    await laptop.flush();
    expect(await laptop.tree()).toEqual({ "home/n/a.txt": "a", "home/n/b.txt": "b", "home/n/c.txt": "c" });
  });

  // T5.34
  describe("ten days offline, and ordinary cleanup elsewhere: no false alarm", () => {
    const cases: Array<[string, (w: World, x: Awaited<ReturnType<typeof start>>) => Promise<void> | void]> = [
      ["plainly", () => {}],
      ["the delete event was taken in by a read", async (w, { L, laptop }) => { L.online = true; w.indexer.hook = ({ actor, op }) => { if (actor === "laptop" && op === "exists") throw new Error("http error"); }; await laptop.list("home"); w.indexer.hook = undefined; }],
      ["a slab repair hides everything", (w) => { w.indexer.repair([...w.indexer.accounts.keys()][0]); }],
      ["the indexer answers with errors at first", (w) => { let n = 0; w.indexer.hook = ({ actor }) => { if (actor === "laptop" && ++n < 6) throw new Error("http error: 502"); }; }],
    ];
    for (const [name, act] of cases) test(name, async () => {
      const w = new World();
      const x = await start(w);
      const { L, laptop, phone } = x;
      L.online = false;
      await laptop.put("home/n/late.txt", "late");
      for (let day = 0; day < 10; day++) {
        await phone.put(`home/day${day}.txt`, `${day}`);
        await phone.put(`home/n${day}/x.txt`, `${day}`);
        // The root folder gets a new version too.
        await w.run((phone.s5 as any).inside.raw.runTransactionOnDirectory(await (phone.s5 as any).inside.raw._buildRootWriteURI(), async (d: any) => { d.header.day = day; return d; }));
        await phone.flush();
        await w.pass(DAY);
        await compactAll(w, phone);
      }
      const remembered = (await (laptop.s5 as any).inside.state.get("meta", "remembered")).id;
      expect(w.account.objects.has(remembered)).toBe(false);
      await act(w, x);
      L.online = true;
      await w.pass(2 * HOUR);
      expect(laptop.of("upload-blocked").map((e) => e.reason)).not.toContain("account-emptied");
      expect(laptop.s5.status().waiting.files).toBe(0);
      expect(await phone.get("home/n/late.txt")).toBe("late");
      w.indexer.hook = undefined;
    }, 60_000);
  });
});

// T5.29
describe("the app decides about an emptied account", () => {
  async function emptied(w: World) {
    const x = await start(w);
    x.L.online = false;
    await x.laptop.put("home/n/c.txt", "c");
    w.indexer.withdraw(w.user, APP.id);
    await w.pass(30 * MINUTE);
    await approve(w, x.phone);
    await w.run(x.phone.s5.resolveEmptiedAccount("upload"));
    await x.phone.put("home/n/b.txt", "phone's b");
    await x.phone.put("home/n/p.txt", "p2");
    await x.phone.flush();
    await w.pass(MINUTE);
    x.L.online = true;
    await w.pass(MINUTE);
    expect(x.laptop.s5.status().blocked?.reason).toBe("account-emptied");
    return x;
  }
  test("upload: what is here goes up and is joined with what the phone has stored; what is not here is named", async () => {
    const w = new World();
    const { laptop, phone } = await emptied(w);
    expect(await w.run(laptop.s5.resolveEmptiedAccount("upload"))).toEqual(["home/never-read-here.txt"]);
    await laptop.flush();
    await w.pass(HOUR);
    const tree = await laptop.tree();
    expect(tree).toMatchObject({ "home/n/a.txt": "a", "home/n/b.txt": "phone's b", "home/n/c.txt": "c", "home/n/p.txt": "p2" });
    expect(Object.values(tree)).toContain("b"); // beside the phone's
    expect(await phone.tree()).toEqual(tree); // and so everything that is listed can be read
    expect(laptop.s5.status().blocked).toBeUndefined();
  });
  test("discard: nothing of the old account is left", async () => {
    const w = new World();
    const { L, laptop, phone } = await emptied(w);
    const lost = await w.run(laptop.s5.resolveEmptiedAccount("discard"));
    expect(lost).toContain("home/never-read-here.txt");
    const tree = await phone.tree();
    expect(await laptop.tree()).toEqual(tree);
    await laptop.put("home/n/new.txt", "new");
    await laptop.flush();
    await w.pass(3000);
    expect(await phone.get("home/n/new.txt")).toBe("new");
    await laptop.close();
    expect((await L.connect()).status).toBe("connected");
  });
});
