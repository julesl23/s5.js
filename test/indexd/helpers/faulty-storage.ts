import { MemoryStore, type LocalStorage, type LocalStore } from "../../../src/indexd/local-store.js";
import { S5IndexdLocalStorageError } from "../../../src/indexd/errors.js";

/** A device's storage that can stop at any write, or be full. `reopen()` gives what survived. */
export class FaultyStorage implements LocalStorage {
  readonly kind = "memory" as const;
  commits = 0;
  /** The device dies before (or after) this write. */
  dieAt = Infinity;
  dieAfter = false;
  dead = false;
  full = false;
  /** Room for this many bytes in all. */
  fullAbove = Infinity;
  constructor(readonly store = new MemoryStore()) {}
  async open(): Promise<LocalStore> {
    const never = () => new Promise<never>(() => {});
    return {
      get: (k) => (this.dead ? never() : this.store.get(k)),
      keys: (p) => (this.dead ? never() : this.store.keys(p)),
      commit: async (expected, writes) => {
        if (this.dead) return never();
        if (this.full && writes.some(([, v]) => v !== undefined && v.length > 10_000)) throw new S5IndexdLocalStorageError("full");
        if (this.fullAbove < Infinity) {
          const after = new Map([...this.store.items].map(([k, v]) => [k, v.value.length]));
          let grows = false;
          for (const [k, v] of writes) { if ((v?.length ?? 0) > (after.get(k) ?? 0)) grows = true; if (v) after.set(k, v.length); else after.delete(k); }
          if (grows && [...after.values()].reduce((a, b) => a + b, 0) > this.fullAbove) throw new S5IndexdLocalStorageError("full");
        }
        const n = ++this.commits;
        if (n === this.dieAt && !this.dieAfter) { this.dead = true; return never(); }
        const r = await this.store.commit(expected, writes);
        if (n === this.dieAt) { this.dead = true; return never(); }
        return r;
      },
      close: async () => {},
      destroy: () => this.store.destroy(),
    };
  }
  reopen(): FaultyStorage { return new FaultyStorage(this.store); }
}
