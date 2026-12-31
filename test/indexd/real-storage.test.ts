import { mkdtempSync, readFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { JSCryptoImplementation } from "../../src/api/crypto/js.js";
import { isS5IndexdClosedError } from "../../src/indexd/errors.js";
import { directoryStore } from "../../src/indexd/local-store.js";
import { indexedDbStorage } from "../../src/indexd/local-store-idb.js";
import { failure } from "./helpers/core.js";
import { MINUTE, World } from "./helpers/person.js";

/** The whole module with the storages that apps use, and with the real cryptography. */
describe("in a browser: IndexedDB", () => {
  beforeEach(() => { vi.stubGlobal("indexedDB", new IDBFactory()); });
  afterEach(() => { vi.unstubAllGlobals(); });
  test("save, close, open offline, upload, two tabs, sign out", async () => {
    const w = new World();
    const d = w.device("laptop");
    d.crypto = new JSCryptoImplementation();
    d.storage = indexedDbStorage();
    const a = await d.open();
    expect(a.s5.status().localStorage.kind).toBe("indexeddb");
    await a.put("home/n/a.txt", "a");
    expect(await a.close()).toBeGreaterThan(0);
    d.online = false;
    const b = await d.open(), c = await d.open();
    expect(await b.get("home/n/a.txt")).toBe("a");
    await w.run(Promise.all([b.fs.put("home/n/b.txt", "b"), c.fs.put("home/n/c.txt", "c")]));
    expect(await b.list("home/n")).toEqual(["a.txt", "b.txt", "c.txt"]);
    d.online = true;
    await b.flush();
    await w.pass(3000);
    const phone = w.device("phone");
    phone.crypto = d.crypto;
    expect(await (await phone.open()).list("home/n")).toEqual(["a.txt", "b.txt", "c.txt"]);
    await w.pass(MINUTE);
    await w.run(b.s5.signOut());
    expect(isS5IndexdClosedError(await w.run(failure(c.fs.put("home/d.txt", "d"))))).toBe(true);
    expect((await d.connect()).status).toBe("approval-required");
  }, 30_000);
});

describe("in Node: a folder (T5.26)", () => {
  test("survives a restart, belongs to one process, and shows nothing of what is in it", async () => {
    const path = mkdtempSync(join(tmpdir(), "s5-indexd-test-"));
    try {
      const w = new World();
      const d = w.device("server");
      d.crypto = new JSCryptoImplementation();
      d.storage = directoryStore(path);
      const a = await d.open();
      await a.put("home/private-name/a.txt", "private content");
      // Opened twice in one process: like two tabs, both see everything (T5.3).
      const second = await d.open();
      await w.run(Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : second).fs.put(`home/both/${i}.txt`, `<${i}>`))));
      expect(await a.list("home/both")).toHaveLength(10);
      await second.put("home/private-name/b.txt", "b");
      await second.close();
      await a.put("home/private-name/c.txt", "c");
      await a.close();
      const all = (at: string): Buffer[] => readdirSync(at).flatMap((n) => (statSync(join(at, n)).isDirectory() ? all(join(at, n)) : [readFileSync(join(at, n))]));
      const raw = Buffer.concat(all(path));
      expect(raw.length).toBeGreaterThan(1000);
      for (const secret of ["private", "home", "a.txt"]) expect(raw.includes(secret)).toBe(false);
      const b = await d.open();
      expect(b.s5.status().localStorage).toEqual({ kind: "directory", persistent: true });
      expect(await b.get("home/private-name/a.txt")).toBe("private content");
      expect(await b.list("home/private-name")).toEqual(["a.txt", "b.txt", "c.txt"]);
      expect(await b.list("home/both")).toHaveLength(10);
      await b.flush();
      const c = await d.open();
      await w.run(b.s5.signOut());
      expect(isS5IndexdClosedError(await w.run(failure(c.fs.put("home/d.txt", "d"))))).toBe(true);
      await c.close();
      expect((await d.connect()).status).toBe("approval-required");
    } finally { rmSync(path, { recursive: true, force: true }); }
  }, 30_000);
});
