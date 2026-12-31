/** The device's storage in a browser: IndexedDB, shared by the tabs of a site (D5.2). */
import { deleteDB, openDB, type IDBPDatabase } from "idb";
import { S5IndexdEnvironmentError, S5IndexdLocalStorageError } from "./errors.js";
import type { LocalStorage, LocalStore, StoredItem } from "./local-store.js";

const failed = (e: any) =>
  e?.name === "QuotaExceededError" ? new S5IndexdLocalStorageError("full", String(e?.message)) : new S5IndexdLocalStorageError("unavailable", String(e?.message ?? e));
const newStamp = () => { const b = crypto.getRandomValues(new Uint32Array(3)); return `${b[0].toString(36)}${b[1].toString(36)}${b[2].toString(36)}`; };

class IdbStore implements LocalStore {
  constructor(private readonly db: IDBPDatabase, private readonly name: string) {}

  get(key: string): Promise<StoredItem | undefined> { return this.db.get("items", key); }
  keys(prefix: string): Promise<string[]> {
    return this.db.getAllKeys("items", IDBKeyRange.bound(prefix, prefix + "\uffff")) as Promise<string[]>;
  }
  async commit(expected: ReadonlyArray<readonly [string, string | undefined]>, writes: ReadonlyArray<readonly [string, Uint8Array | undefined]>): Promise<boolean> {
    // "strict": by default browsers report success before the data has reached the disk.
    const tx = this.db.transaction(["items", "stamps"], "readwrite", { durability: "strict" });
    try {
      const stamps = tx.objectStore("stamps");
      const items = tx.objectStore("items");
      const now = await Promise.all(expected.map(([key]) => stamps.get(key)));
      if (expected.some(([, stamp], i) => now[i] !== stamp)) { await tx.done; return false; }
      for (const [key, value] of writes) {
        if (value === undefined) { void items.delete(key).catch(() => {}); void stamps.delete(key).catch(() => {}); continue; }
        const stamp = newStamp();
        // A failed request aborts the transaction; `done` reports it.
        void items.put({ value, stamp }, key).catch(() => {});
        void stamps.put(stamp, key).catch(() => {});
      }
      await tx.done;
      return true;
    } catch (e) {
      await tx.done.catch(() => {});
      throw failed((tx as any).error ?? e);
    }
  }
  async close(): Promise<void> { this.db.close(); }
  async destroy(): Promise<void> {
    // Emptied first: other tabs that still have it open then notice, and nothing is left if the browser waits for them.
    const tx = this.db.transaction(["items", "stamps"], "readwrite", { durability: "strict" });
    void tx.objectStore("items").clear();
    void tx.objectStore("stamps").clear();
    await tx.done;
    this.db.close();
    void deleteDB(this.name).catch(() => {});
  }
}

export function indexedDbStorage(): LocalStorage {
  return {
    kind: "indexeddb",
    async open(name, closed) {
      if (typeof indexedDB === "undefined") throw new S5IndexdEnvironmentError("no-local-storage");
      const full = `s5-indexd-${name}`;
      try {
        const db = await openDB(full, 1, {
          upgrade(d) { d.createObjectStore("items"); d.createObjectStore("stamps"); },
          // A later release raises the version, or the user signs out: do not stand in the way.
          blocking(_now, wanted) { closed?.(wanted === null ? "removed" : "newer"); db.close(); },
          terminated() { closed?.("removed"); },
        });
        return new IdbStore(db, full);
      } catch (e) {
        throw new S5IndexdEnvironmentError("no-local-storage", String((e as Error)?.message ?? e));
      }
    },
    persistent: async () => (globalThis as any).navigator?.storage?.persisted?.(),
    // Firefox asks the user, and the promise settles only when they have answered (measured, Phase 0, Q7).
    askToPersist: () => void (globalThis as any).navigator?.storage?.persist?.().catch(() => {}),
  };
}
