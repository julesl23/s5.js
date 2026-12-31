import { describe, expect, test } from "vitest";
import { isS5IndexerUnavailableError } from "../../src/indexd/errors.js";
import { memoryStorage } from "../../src/indexd/local-store.js";
import { device, failure, text, world } from "./helpers/core.js";

describe("when the index is brought up to date (D4.5)", () => {
  // T3.10
  test("twenty reads at once on an old index share one sync, reads on a fresh one start none", async () => {
    const w = world();
    const d = await device(w, "laptop");
    let lists = 0;
    w.indexer.hook = ({ op, when }) => { if (op === "list" && when === "before") lists++; };
    await w.run(Promise.all(Array.from({ length: 20 }, () => d.sync.refresh())));
    expect(lists).toBe(1);
    await w.run(d.sync.refresh());
    expect(lists).toBe(1);
    await w.clock.advance(2001);
    await w.run(Promise.all(Array.from({ length: 20 }, () => d.sync.refresh())));
    expect(lists).toBe(2);
  });

  test("offline: an ordinary read does not wait, a fresh one is refused; after a failure it is left alone for 30 s", async () => {
    const w = world();
    const d = await device(w, "laptop");
    d.surroundings.isOnline = false;
    const t = w.clock.time;
    await w.run(d.sync.refresh());
    expect(w.clock.time).toBe(t);
    expect(isS5IndexerUnavailableError(await w.run(failure(d.sync.refresh({ fresh: true }))))).toBe(true);
    // The system believes in a connection, but the indexer does not answer.
    d.surroundings.isOnline = true;
    let asked = 0;
    w.indexer.hook = () => { asked++; throw new Error("http error"); };
    await w.clock.advance(31_000);
    await w.run(d.sync.refresh());
    expect(asked).toBe(1);
    await w.run(d.sync.refresh());
    expect(asked).toBe(1);
    await w.clock.advance(31_000);
    await w.run(d.sync.refresh());
    expect(asked).toBe(2);
  });

  test("a slow indexer holds an ordinary read up for 3 s at most", async () => {
    const w = world();
    const d = await device(w, "laptop");
    w.indexer.hook = ({ when }) => (when === "before" ? w.clock.sleep(20_000) : undefined);
    const t = w.clock.time;
    await w.run(d.sync.refresh());
    expect(w.clock.time - t).toBe(3000);
  });

  test("a sync asked for now begins now: one that is running already does not count", async () => {
    const w = world();
    const d = await device(w, "laptop");
    let open!: () => void;
    let lists = 0;
    const gate = new Promise<void>((r) => (open = r));
    w.indexer.hook = ({ op, when }) => { if (op === "list" && when === "after" && ++lists === 1) return gate; };
    const first = d.sync.sync();
    await w.clock.settle();
    await d.store(text("later"));
    await w.clock.advance(1500);
    const [a, b] = [d.sync.sync(), d.sync.sync()];
    open();
    await w.run(first);
    await w.run(Promise.all([a, b]));
    expect(lists).toBe(2);
    expect(await d.state.all("blob")).toHaveLength(1);
  });

  test("two tabs that sync at once do not undo each other", async () => {
    const w = world();
    const storage = memoryStorage();
    const [a, b] = [await device(w, "laptop", { storage }), await device(w, "laptop", { storage })];
    const [id] = await w.run(a.store(text("x")));
    await w.clock.advance(1500);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let first = true;
    w.indexer.hook = ({ op, when }) => { if (op === "list" && when === "after" && first) { first = false; return gate; } };
    const slow = a.sync.sync(); // has seen x alive
    await w.clock.settle();
    await a.raw.remove(id);
    await w.clock.advance(1500);
    await w.run(b.sync.sync()); // sees x deleted
    open();
    await w.run(slow);
    expect(await a.state.all("blob")).toEqual([]);
  });
});
