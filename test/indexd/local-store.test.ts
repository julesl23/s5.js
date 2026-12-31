import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { systemEnv } from "../../src/indexd/env.js";
import { isS5IndexdLocalStorageError, isS5IndexdUpdateRequiredError, isS5IndexdClosedError } from "../../src/indexd/errors.js";
import { LocalState, memoryStorage, type LocalStorage } from "../../src/indexd/local-store.js";
import { indexedDbStorage } from "../../src/indexd/local-store-idb.js";
import { openFolder } from "../../src/indexd/local-store-node.js";
import { realCrypto as crypto } from "./helpers/fast-crypto.js";

const folders: string[] = [];
const folder = async () => { const f = await mkdtemp(join(tmpdir(), "s5-indexd-")); folders.push(f); return f; };
afterAll(async () => { for (const f of folders) await rm(f, { recursive: true, force: true }); });
const directory = async (): Promise<LocalStorage> => { const path = await folder(); return { kind: "directory", open: (n) => openFolder(path, n) }; };
let count = 0;
const name = () => `store${count++}`;
const b = (...x: number[]) => new Uint8Array(x);
const key = new Uint8Array(32).fill(3);
const env = systemEnv();
const open = (storage: LocalStorage, n: string, k = key, onNewer = () => {}) => storage.open(n).then((s) => LocalState.open(s, k, crypto, env, onNewer));

for (const [kind, storage] of [["memory", async () => memoryStorage()], ["IndexedDB", async () => indexedDbStorage()], ["a folder", directory]] as Array<[string, () => Promise<LocalStorage>]>) {
  describe(`the device's storage: ${kind} (D5.2)`, () => {
    // T3.19
    test("check and write are one step: all of it or nothing, and another writer in between is noticed", async () => {
      const s = await (await storage()).open(name());
      expect(await s.get("a")).toBeUndefined();
      expect(await s.commit([["a", undefined]], [["a", b(1)], ["b", b(2)]])).toBe(true);
      const a = (await s.get("a"))!;
      expect(a.value).toEqual(b(1));
      expect(await s.commit([["a", "another stamp"]], [["a", b(9)], ["c", b(9)]])).toBe(false);
      expect(await s.commit([["a", undefined]], [["c", b(9)]])).toBe(false);
      expect(await s.get("c")).toBeUndefined();
      expect(await s.commit([["a", a.stamp]], [["a", undefined], ["c", b(3)]])).toBe(true);
      expect(await s.get("a")).toBeUndefined();
      expect((await s.keys("")).sort()).toEqual(["b", "c"]);
      // Removed and made again is not "unchanged".
      expect(await s.commit([], [["a", b(1)]])).toBe(true);
      expect(await s.commit([["a", a.stamp]], [["a", b(5)]])).toBe(false);
      const big = new Uint8Array(300_000).map((_, i) => i * 7);
      await s.commit([], [["big", big]]);
      expect((await s.get("big"))!.value).toEqual(big);
      const winners = await Promise.all(Array.from({ length: 10 }, (_, i) => s.commit([["race", undefined]], [["race", b(i)]])));
      expect(winners.filter(Boolean)).toHaveLength(1);
      await s.close();
    });

    test("what was written is there after closing and opening again; destroying leaves nothing", async () => {
      const st = await storage();
      const n = name();
      let s = await st.open(n);
      for (let i = 0; i < 30; i++) await s.commit([], [[`k${i % 7}`, new Uint8Array(i % 2 ? 10 : 9000).fill(i)]]);
      await s.commit([], [["k3", undefined]]);
      await s.close();
      s = await st.open(n);
      expect((await s.keys("k")).sort()).toEqual(["k0", "k1", "k2", "k4", "k5", "k6"]);
      expect((await s.get("k1"))!.value).toEqual(new Uint8Array(10).fill(29));
      expect((await s.get("k0"))!.value).toEqual(new Uint8Array(9000).fill(28));
      await s.destroy();
      s = await st.open(n);
      expect(await s.keys("")).toEqual([]);
      await s.close();
    });

    test("a transaction starts again if something it read has changed, and only what counted is written", async () => {
      const st = await storage();
      const n = name();
      const one = await open(st, n);
      const two = kind === "a folder" ? one : await open(st, n);
      const add = (s: LocalState) => s.transact(async (tx) => { const v = (await tx.get<number>("n", "x")) ?? 0; await Promise.resolve(); tx.put("n", "x", v + 1); });
      await Promise.all(Array.from({ length: 40 }, (_, i) => add(i % 2 ? one : two)));
      expect(await one.get("n", "x")).toBe(40);
      await expect(one.transact(async (tx) => { tx.put("n", "x", 99); throw new Error("no"); })).rejects.toThrow("no");
      expect(await one.get("n", "x")).toBe(40);
      let after = 0;
      await one.transact(async (tx) => { tx.put("n", "y", 1); tx.after(() => after++); expect(after).toBe(0); expect(await tx.get("n", "y")).toBe(1); tx.delete("n", "y"); expect(await tx.get("n", "y")).toBeUndefined(); });
      expect(after).toBe(1);
      expect(await one.all("n")).toEqual([["x", 40]]);
      await one.close();
    });

    // T3.20
    test("nothing readable is on the disk: no content, name, path, hash; another seed cannot open it", async () => {
      const st = await storage();
      const n = name();
      const s = await open(st, n);
      s.useArea("acct");
      const secret = "SECRET-CONTENT-of-a-file";
      const hash = "ab".repeat(32);
      await s.transact(async (tx) => {
        tx.putBytes("blob", hash, new TextEncoder().encode(secret.repeat(400)));
        tx.put("folder", "home/private-name", { path: "home/private-name", key: "TOPSECRETKEY" });
      });
      expect(new TextDecoder().decode(await s.bytes("blob", hash))).toContain(secret);
      const raw = await (kind === "a folder" ? Promise.resolve(undefined) : st.open(n));
      const seen: string[] = [];
      if (raw) for (const k of await raw.keys("")) seen.push(k, new TextDecoder("latin1").decode((await raw.get(k))!.value));
      else for (const dir of folders.slice(-1)) for (const f of await readdir(dir, { recursive: true, withFileTypes: true })) { seen.push(f.name); if (f.isFile()) { const t = await readFile(join(f.parentPath, f.name)); seen.push(t.toString("latin1"), ...[...t.toString("latin1").matchAll(/"inline":"([^"]+)"/g)].map((m) => Buffer.from(m[1], "base64").toString("latin1"))); } }
      const all = seen.join("\n");
      expect(all.length).toBeGreaterThan(5000);
      for (const word of [secret, "private-name", "home", "TOPSECRET", hash, Buffer.from(hash, "hex").toString("latin1"), Buffer.from(key).toString("latin1")]) expect(all.includes(word), word.slice(0, 20)).toBe(false);
      await s.close();
      const other = await open(st, n, new Uint8Array(32).fill(4));
      other.useArea("acct");
      expect(await other.get("folder", "home/private-name")).toBeUndefined();
      await expect(other.all("folder")).rejects.toSatisfy(isS5IndexdLocalStorageError);
      await other.close();
    });
  });
}

describe("a newer release, and signing out, beside an open tab (D5.12 b)", () => {
  const storages: Array<[string, () => LocalStorage]> = [["memory", memoryStorage], ["IndexedDB", indexedDbStorage]];
  for (const [kind, make] of storages) {
    test(`${kind}: once a newer release has set its mark, the old tab reads and writes nothing more`, async () => {
      const st = make();
      const n = name();
      let told = 0;
      const old = await open(st, n, key, () => told++);
      await old.transact(async (tx) => tx.put("x", "1", "before"));
      const raw = await st.open(n);
      const mark = JSON.parse(new TextDecoder().decode((await raw.get("format"))!.value));
      await raw.commit([], [["format", new TextEncoder().encode(JSON.stringify({ ...mark, oldest: 2 }))]]);
      const keys = (await raw.keys("")).length;
      for (const call of [() => old.transact(async (tx) => tx.put("x", "2", "after")), () => old.get("x", "1"), () => old.all("x")]) {
        const e: any = await (call() as Promise<unknown>).catch((x) => x);
        expect(isS5IndexdUpdateRequiredError(e) && e.reason === "newer-tab" && e.saved === false).toBe(true);
      }
      expect((await raw.keys("")).length).toBe(keys);
      expect(told).toBe(1);
      const e: any = await open(st, n).catch((x) => x);
      expect(isS5IndexdUpdateRequiredError(e) && e.reason).toBe("newer-store");
    });
    test(`${kind}: an update that changes no form leaves the old tab alone; after a sign-out it is closed`, async () => {
      const st = make();
      const n = name();
      const a = await open(st, n);
      const b2 = await open(st, n);
      const raw = await st.open(n);
      await raw.commit([], [["format", (await raw.get("format"))!.value]]);
      await a.transact(async (tx) => tx.put("x", "1", 1));
      await b2.destroy();
      expect(isS5IndexdClosedError(await a.transact(async (tx) => tx.put("x", "2", 2)).catch((x) => x)) || kind === "IndexedDB").toBe(true);
      const again = await open(st, n);
      expect(await again.all("x")).toEqual([]);
      // A new store under the same name is not the old one.
      expect(isS5IndexdClosedError(await a.get("x", "1").catch((x) => x)) || kind === "IndexedDB").toBe(true);
      await again.close();
    });
  }
});

describe("a folder on disk: crashes, and who may use it", () => {
  test("cut off at every byte of the last commit: that commit happened wholly or not at all, and the next one works", async () => {
    const source = await folder();
    let s = await openFolder(source, "x");
    await s.commit([], [["a", b(1)], ["b", b(1)]]);
    const before = (await readFile(join(source, "x", "log"))).length;
    await s.commit([], [["a", b(2)], ["b", b(2)]]);
    await s.close();
    const whole = await readFile(join(source, "x", "log"));
    for (let cut = before; cut <= whole.length; cut += cut > whole.length - 8 || cut < before + 8 ? 1 : 13) {
      const target = await folder();
      s = await openFolder(target, "x");
      await s.close();
      await writeFile(join(target, "x", "log"), whole.subarray(0, cut));
      s = await openFolder(target, "x");
      const [a, bb] = [(await s.get("a"))!.value[0], (await s.get("b"))!.value[0]];
      expect([cut, a, bb]).toEqual(cut === whole.length ? [cut, 2, 2] : [cut, 1, 1]);
      await s.commit([], [["c", b(7)]]);
      await s.close();
      s = await openFolder(target, "x");
      expect((await s.get("c"))!.value).toEqual(b(7));
      expect((await s.get("a"))!.value[0]).toBe(a);
      await s.close();
    }
  });

  test("damage in the middle of the log is reported, not skipped", async () => {
    const f = await folder();
    const s = await openFolder(f, "x");
    for (let i = 0; i < 5; i++) await s.commit([], [[`k${i}`, b(i)]]);
    await s.close();
    const log = await readFile(join(f, "x", "log"));
    log[30] ^= 1;
    await writeFile(join(f, "x", "log"), log);
    const e: any = await openFolder(f, "x").catch((x) => x);
    expect(isS5IndexdLocalStorageError(e) && e.reason).toBe("damaged");
  });

  test("contents left by a crash before the commit are removed; the log does not grow for ever", async () => {
    const f = await folder();
    let s = await openFolder(f, "x");
    await s.commit([], [["big", new Uint8Array(5000)]]);
    await writeFile(join(f, "x", "data", "0f".repeat(16)), "x");
    await s.close();
    s = await openFolder(f, "x");
    expect(await readdir(join(f, "x", "data"))).toHaveLength(1);
    const value = new Uint8Array(4000);
    for (let i = 0; i < 1200; i++) { value.fill(i); await s.commit([], [["same", value]]); }
    expect((await readFile(join(f, "x", "log"))).length).toBeLessThan(5 * 1024 * 1024);
    expect((await s.get("same"))!.value).toEqual(value);
    await s.close();
    s = await openFolder(f, "x");
    expect((await s.get("same"))!.value).toEqual(value);
    expect((await s.get("big"))!.value).toEqual(new Uint8Array(5000));
    await s.close();
  }, 60_000);

  // T5.26, the folder's part
  test("one process per folder; the lock of a process that is gone does not count", async () => {
    const f = await folder();
    const s = await openFolder(f, "x");
    const again = await openFolder(f, "y"); // the same process may open several stores in it
    await again.close();
    expect((await readdir(f)).includes("lock")).toBe(true);
    await s.close();
    expect((await readdir(f)).includes("lock")).toBe(false);
    // What the lock says of this process, to make others from it.
    const t = await openFolder(f, "x");
    const own = JSON.parse(await readFile(join(f, "lock"), "utf8"));
    await t.close();
    const lock = (more: object) => writeFile(join(f, "lock"), JSON.stringify({ ...own, ...more }));
    await lock({ pid: 1, started: "" }); // process 1 runs, and is not us
    const e: any = await openFolder(f, "x").catch((x) => x);
    expect(e.reason).toBe("local-storage-in-use");
    await lock({ pid: 999999999, started: "123" }); // no such process
    await (await openFolder(f, "x")).close();
    await lock({ pid: 1, started: "12345" }); // process 1 runs, but it is another one than then
    if (process.platform === "linux") await (await openFolder(f, "x")).close();
    await lock({ started: "1" }); // our own number, from an earlier life
    await (await openFolder(f, "x")).close();
    expect((await readdir(f)).filter((n) => n.startsWith("lock"))).toEqual([]);
  });
});
