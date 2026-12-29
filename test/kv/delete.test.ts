/** Deleting local records (beta.59): the progress of an upload is removed when the app forgets it. */
import "fake-indexeddb/auto";
import { describe, expect, test } from "vitest";
import { IDBStore } from "../../src/kv/idb.js";
import type { KeyValueStore } from "../../src/kv/kv.js";
import { MemoryLevelStore } from "../../src/kv/memory_level.js";

const k = (s: string) => new TextEncoder().encode(s);
const stores: Array<[string, () => Promise<KeyValueStore>]> = [
  ["IDBStore", () => IDBStore.open(`delete-${Math.random()}`)],
  ["MemoryLevelStore", () => MemoryLevelStore.open()],
];

describe.each(stores)("T1.4 %s.delete", (_name, open) => {
  test("removes one record and leaves the others; an absent one is no error", async () => {
    const store = await open();
    await store.put(k("a"), k("1"));
    await store.put(k("ab"), k("2"));
    await store.delete!(k("a"));
    expect(await store.get(k("a"))).toBeUndefined();
    expect(await store.contains(k("a"))).toBe(false);
    expect(await store.get(k("ab"))).toEqual(k("2"));
    await store.delete!(k("a"));
    await store.put(k("a"), k("3"));
    expect(await store.get(k("a"))).toEqual(k("3"));
  });
});
