import { describe, expect, test } from "vitest";
import { FS5 } from "../../src/fs/fs5.js";
import { FS5Advanced } from "../../src/fs/fs5-advanced.js";
import { DirectoryWalker } from "../../src/fs/utils/walker.js";
import { BatchOperations } from "../../src/fs/utils/batch.js";
import { isS5DirectoryLoadError } from "../../src/fs/errors.js";
import { isS5RegistryUnavailableError } from "../../src/node/errors.js";
import { isS5IndexdLocalStorageError, isS5IndexdUnsupportedError, isS5IndexdWaitingLimitError } from "../../src/indexd/errors.js";
import { MUTATORS, READERS, UNSUPPORTED } from "../../src/indexd/facade.js";
import { hex } from "../../src/indexd/records.js";
import { failure, bytes } from "./helpers/core.js";
import { FaultyStorage } from "./helpers/faulty-storage.js";
import { HOUR, MINUTE, World } from "./helpers/person.js";

const inside = (t: any) => t.s5.inside;

describe("saving (D5.4)", () => {
  // T5.1
  test("every public method of FS5 is classified", () => {
    const known = new Set<string>([...MUTATORS, ...READERS, ...UNSUPPORTED, "constructor", "api", "identity"]);
    const all = Object.getOwnPropertyNames(FS5.prototype).filter((n) => !n.startsWith("_"));
    // `private` is gone at run time; these are the ones without an underscore.
    const internal = ["runTransactionOnDirectory", "getKeySet"];
    expect(all.filter((n) => !known.has(n) && !internal.includes(n))).toEqual([]);
    for (const n of [...MUTATORS, ...READERS, ...UNSUPPORTED]) expect(all).toContain(n);
  });

  test("every change FS5 makes has a folder note, and the key follows from the path", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    const { folders, raw } = inside(t);
    const seen: string[] = [];
    const save = folders.save.bind(folders);
    folders.save = async (entry: any) => {
      const path = folders.tab.paths.get(hex(entry.pk));
      expect(path).toBeDefined();
      expect(hex((await raw._deriveKeySetForPath(path)).publicKey)).toBe(hex(entry.pk));
      seen.push(path);
      return save(entry);
    };
    const odd = "home/my notes/what? a#b/100%/Grüße";
    await t.put(`${odd}/a.txt`, "a");
    expect(seen).toContain(odd);
    expect(await t.get(`${odd}/a.txt`)).toBe("a");
    await w.run(t.fs.createDirectory("home", "new"));
    await w.run(t.fs.createFile("home/new", "empty.txt", { ts: 1, data: new Uint8Array() } as any).catch(() => t.fs.createFile("home/new", "empty.txt", { ts: 1 } as any, "text/plain")));
    await t.delete(`${odd}/a.txt`);
    expect(await t.delete(odd)).toBe(true);
    await w.run(t.fs.ensureIdentityInitialized());
    expect(await w.run(t.fs.repairDirectory("home/new"))).toMatchObject({ repaired: false, reason: "loadable" });
    expect(seen.length).toBeGreaterThan(8);
    await t.flush();
    await w.pass(3000);
    const phone = await w.device("phone").open();
    expect(await phone.list("home")).toEqual(await t.list("home"));
  });

  // T5.2
  test("a save never waits for the network", async () => {
    const w = new World();
    const d = w.device("laptop");
    const t = await d.open();
    await w.pass(HOUR);
    w.indexer.hook = () => new Promise<void>(() => {});
    const at = w.clock.time;
    await t.put("home/a.txt", "a");
    await t.put("home/new/deep/b.txt", "b");
    await w.run(t.fs.createDirectory("home", "c"));
    expect(await t.delete("home/a.txt")).toBe(true);
    expect(w.clock.time - at).toBeLessThan(500);
    t.crash();
    const again = await d.open();
    d.online = false;
    expect(await again.tree()).toEqual({ "home/new/deep/b.txt": "b", "home/c": null });
  });

  // T5.3
  test("a crash at any local write: what was acknowledged is there, and nothing is listed that is not", async () => {
    let writes = 0;
    for (let at = 0, after = false; ; after = !after, at += after ? 0 : 1) {
      const w = new World();
      const d = w.device("laptop");
      const storage = new FaultyStorage();
      d.storage = storage;
      const t = await d.open();
      await t.put("home/n/old.txt", "old");
      d.online = false;
      const start = storage.commits;
      if (at) { storage.dieAt = start + at; storage.dieAfter = after; }
      const done: string[] = [];
      const work = (async () => {
        await t.fs.put("home/n/a.txt", "a"); done.push("home/n/a.txt");
        await t.fs.put("home/n/m/b.txt", "b"); done.push("home/n/m/b.txt");
        await t.fs.put("home/n/old.txt", "new"); done.push("new");
      })();
      work.catch(() => {});
      await w.pass(2000);
      if (!at) { writes = storage.commits - start; expect(done).toHaveLength(3); continue; }
      t.crash();
      d.storage = storage.reopen();
      const again = await d.open();
      const tree = await again.tree();
      for (const f of done.filter((x) => x !== "new")) expect([at, after, tree[f]]).toEqual([at, after, f.at(-5)]);
      expect(tree["home/n/old.txt"]).toBe(done.includes("new") ? "new" : tree["home/n/old.txt"] === "new" ? "new" : "old");
      await again.close();
      if (at >= writes && after) break;
    }
    expect(writes).toBeGreaterThan(8);
  }, 60_000);

  // T5.4
  test("the device is full: refused, and everything saved before is intact and goes up", async () => {
    const w = new World();
    const d = w.device("laptop");
    const storage = new FaultyStorage();
    d.storage = storage;
    const t = await d.open();
    await t.put("home/a.txt", "a");
    storage.full = true;
    const e = await w.run(failure(t.fs.put("home/big.bin", bytes(50_000))));
    expect(isS5IndexdLocalStorageError(e) && e.reason).toBe("full");
    expect(await t.list("home")).toEqual(["a.txt"]);
    await t.flush();
    await w.pass(3000);
    expect(await (await w.device("phone").open()).tree()).toEqual({ "home/a.txt": "a" });
  });

  // T5.8, T5.9
  test("what this version does not have says so, and stores nothing", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    const commits = (await inside(t).state.all("file")).length;
    for (const m of UNSUPPORTED) expect(isS5IndexdUnsupportedError(await failure((t.fs as any)[m](new Blob(["x"]), "home/a")))).toBe(true);
    expect(isS5IndexdUnsupportedError(await failure((t.fs as any).api.uploadBlob(new Blob(["x"]))))).toBe(true);
    expect(isS5IndexdUnsupportedError(await failure((t.fs as any).api.registrySet({})))).toBe(true);
    expect(isS5IndexdUnsupportedError(await failure(t.fs.get("fs5://abc/x")))).toBe(true);
    expect((await inside(t).state.all("file")).length).toBe(commits);
    await t.put("home/a.txt", "put uses the first of them inside FS5");
    expect((t.fs as any).identity).toBeUndefined();
  });

  test("the helpers around FS5 work on it: walker, batch, FS5Advanced, encrypted files", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await t.put("home/docs/a.txt", "a");
    await t.put("home/docs/b/c.txt", "secret", { encryption: { algorithm: "xchacha20-poly1305" } });
    const cid = await w.run(new FS5Advanced(t.fs).pathToCID("home/docs/a.txt"));
    expect(await w.run(new FS5Advanced(t.fs).getByCID(cid))).toBe("a");
    const found = await w.run((async () => { const out: string[] = []; for await (const e of new DirectoryWalker(t.fs, "home").walk()) out.push(e.path); return out.sort(); })());
    expect(found.some((p) => p.endsWith("c.txt"))).toBe(true);
    await w.run(new BatchOperations(t.fs).copyDirectory("home/docs", "home/copy"));
    await t.flush();
    await w.pass(3000);
    const phone = await w.device("phone").open();
    expect(await phone.get("home/copy/b/c.txt")).toBe("secret");
    await w.run(new BatchOperations(phone.fs).deleteDirectory("home/docs", { recursive: true }));
    expect(await phone.list("home")).toEqual(["copy"]);
  });

  // T3.13
  test("an empty file", async () => {
    const w = new World();
    const t = await w.device("laptop").open();
    await t.put("home/empty.txt", "");
    await w.run(t.fs.put("home/empty.bin", new Uint8Array(0)));
    await t.put("home/a.txt", "a");
    await t.flush();
    await w.pass(3000);
    const phone = await w.device("phone").open();
    expect(await phone.list("home")).toEqual(["a.txt", "empty.bin", "empty.txt"]);
    expect(await phone.get("home/a.txt")).toBe("a");
    expect((await phone.get("home/empty.bin"))?.length ?? 0).toBe(0);
  });

  // T3.12
  test("another device's change is seen by the next plain read, together with this device's own", async () => {
    const w = new World();
    const laptop = await w.device("laptop").open(), phone = await w.device("phone").open();
    await laptop.put("home/n/a.txt", "a");
    await laptop.flush();
    await w.pass(3000);
    await phone.put("home/n/b.txt", "b");
    await phone.flush();
    await laptop.put("home/n/mine.txt", "m");
    await w.pass(3000);
    expect(await laptop.list("home/n")).toEqual(["a.txt", "b.txt", "mine.txt"]);
    expect(laptop.s5.status().waiting.files).toBe(1);
  });

  // T3.16
  test("a folder whose blob is being moved is not repaired into an empty one", async () => {
    const w = new World();
    const laptop = await w.device("laptop").open(), phone = await w.device("phone").open();
    await laptop.put("home/n/a.txt", "a");
    await laptop.flush();
    await w.pass(11 * MINUTE);
    await w.run(phone.fs.getMetadata("home"));
    const port = w.indexer.port([...w.indexer.accounts.keys()][0]);
    const { decodeRecord } = await import("../../src/indexd/records.js");
    for (const o of [...w.account.objects.values()]) {
      if (decodeRecord(o.metadata).kind !== "blob") continue;
      const [copy] = await port.send([{ data: o.data, metadata: o.metadata }], { data: 3, parity: 9 });
      await port.pin(copy);
      await port.remove(o.id);
    }
    expect(await w.run(phone.fs.repairDirectory("home/n"))).toMatchObject({ repaired: false, reason: "loadable" });
    expect(await phone.get("home/n/a.txt")).toBe("a");
  });
});

describe("new folders, and opening without a connection (D5.10)", () => {
  // T5.18
  test("a folder is created at once, and joined with one that was there", async () => {
    const w = new World();
    const L = w.device("laptop");
    const laptop = await L.open(), phone = await w.device("phone").open();
    await w.pass(HOUR);
    L.online = false;
    await phone.put("home/trip/p.txt", "p");
    await phone.flush();
    await laptop.put("home/trip/l.txt", "l");
    expect(await laptop.list("home/trip")).toEqual(["l.txt"]);
    await w.pass(HOUR);
    L.online = true;
    await laptop.flush();
    await w.pass(3000);
    for (const t of [laptop, phone]) expect(await t.tree()).toEqual({ "home/trip/l.txt": "l", "home/trip/p.txt": "p" });
    expect(laptop.of("conflict")).toEqual([]);
  });

  test("a delete looks once more before it says that nothing was there", async () => {
    const w = new World();
    const laptop = await w.device("laptop").open(), phone = await w.device("phone").open();
    await laptop.put("home/a.txt", "a");
    await laptop.flush();
    await w.pass(3000);
    expect(await phone.delete("home/a.txt")).toBe(true);
    expect(await phone.delete("home/a.txt")).toBe(false);
  });

  test("the same with a folder that was removed long ago, also when its contents are not here", async () => {
    const w = new World();
    const L = w.device("laptop");
    const laptop = await L.open(), phone = await w.device("phone").open();
    await laptop.put("home/trip/x.txt", "x");
    await laptop.flush();
    await w.pass(3000);
    await phone.delete("home/trip/x.txt");
    await phone.delete("home/trip");
    await phone.flush();
    await w.pass(12 * MINUTE);
    expect(await laptop.list("home")).toEqual([]);
    L.online = false;
    await laptop.put("home/trip/again.txt", "again");
    L.online = true;
    await laptop.flush();
    await w.pass(3000);
    for (const t of [laptop, phone]) expect(await t.tree()).toEqual({ "home/trip/again.txt": "again" });
  });

  // T5.19
  test("the exception is for this one folder only", async () => {
    const w = new World();
    const d = w.device("laptop");
    await d.open();
    const { folders, sync, raw } = inside(await d.open());
    d.online = false;
    await w.pass(2 * MINUTE);
    expect(sync.settled).toBe(false);
    const other = (await raw._deriveKeySetForPath("home/other")).publicKey;
    expect(isS5RegistryUnavailableError(await w.run(failure(raw.api.registryGet(other))))).toBe(true);
    let during: unknown;
    const get = raw.api.registryGet.bind(raw.api);
    raw.api.registryGet = async (pk: Uint8Array) => {
      if (folders.tab.creating.size > 0) during ??= await failure(get(other));
      return get(pk);
    };
    await w.run(raw.createDirectory("home", "mine"));
    expect(isS5RegistryUnavailableError(during)).toBe(true);
  });

  // T5.20
  test("opened offline: lists, reads what is here, saves; a folder never opened here says 'later'", async () => {
    const w = new World();
    const other = await w.device("phone").open();
    await other.put("home/n/a.txt", "a");
    await other.put("home/unseen/b.txt", "b");
    await other.flush();
    await w.pass(3000);
    const d = w.device("laptop");
    const first = await d.open();
    expect(await first.get("home/n/a.txt")).toBe("a");
    await w.pass(MINUTE);
    await first.close();
    d.online = false;
    const t = await d.open();
    expect(await t.list("home")).toEqual(["n", "unseen"]);
    expect(await t.get("home/n/a.txt")).toBe("a");
    await t.put("home/n/new.txt", "new");
    const e = await w.run(failure(t.fs.put("home/unseen/c.txt", "c")));
    expect(isS5DirectoryLoadError(e) && e.retryable).toBe(true);
    expect(e.message).not.toMatch(/not found|does not exist/i);
    expect(await t.s5.waiting()).toEqual(["home/n/new.txt"]);
  });
});

// T5.30
describe("the limit on waiting files (OD10)", () => {
  test("refused above it, deletes and smaller versions always pass, and after an upload there is room", async () => {
    const w = new World();
    const d = w.device("laptop", { maxWaitingBytes: 100_000 });
    const t = await d.open(), second = await d.open();
    d.online = false;
    await w.run(t.fs.put("home/a.bin", bytes(60_000, 1)));
    const files = async () => (await inside(t).state.all("file")).length;
    const before = await files();
    const e = await w.run(failure(second.fs.put("home/b.bin", bytes(50_000, 2))));
    expect(isS5IndexdWaitingLimitError(e)).toBe(true);
    expect(e).toMatchObject({ waitingBytes: 60_000, limitBytes: 100_000, neededBytes: 50_000, retryable: true });
    expect(await t.list("home")).toEqual(["a.bin"]);
    expect(await files()).toBe(before);
    for (let i = 0; i < 20; i++) await w.run(t.fs.put("home/a.bin", bytes(60_000, i + 3))); // only the latest version counts
    expect(t.s5.status().waiting.bytes).toBe(60_000);
    await w.run(t.fs.put("home/c.bin", bytes(39_000, 50)));
    await w.run(t.fs.put("home/a.bin", bytes(59_000, 51)));
    expect(await t.delete("home/c.bin")).toBe(true);
    await w.run(t.fs.put("home/c.bin", bytes(39_000, 50)));
    d.online = true;
    await t.flush();
    expect(t.s5.status().waiting.bytes).toBe(0);
    await w.run(t.fs.put("home/b.bin", bytes(90_000, 2)));
  });
});
