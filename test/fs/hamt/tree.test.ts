/**
 * Phase 1: the tree behind large folders.
 *
 * Every check of a result reloads the tree from its stored bytes: the instance that wrote still
 * has everything in memory, which is how lost saves stayed hidden for so long.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { HAMT } from "../../../src/fs/hamt/hamt.js";
import { HAMTHasher } from "../../../src/fs/hamt/utils.js";
import { decodeS5, encodeS5 } from "../../../src/fs/dirv1/cbor-config.js";
import { PortalNet, hex } from "../helpers/portal-net.js";
import { dirRef, fileRef } from "../helpers/old-folder.js";

const LIMIT = 32;
const open = (net: PortalNet, limit = LIMIT) => new HAMT(net as any, { maxInlineEntries: limit });
/** Store the tree and return the bytes of its listing blob. */
const store = async (t: any): Promise<Uint8Array> => {
  await t.commit?.();
  return t.serialise();
};
const reload = async (net: PortalNet, t: HAMT) => HAMT.deserialise(await store(t), net as any);
const keysOf = async (t: any): Promise<string[]> => {
  const out: string[] = [];
  for await (const [k] of t.entries()) out.push(k);
  return out;
};
const missingByName = async (t: HAMT, keys: Iterable<string>) => {
  const out: string[] = [];
  for (const k of keys) if (!(await t.get(k))) out.push(k);
  return out;
};
/** Repeatable random numbers below n (mulberry32). */
const random = (seed: number) => (n: number) => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
const name = (i: number) => `f:n${i}.txt`;

/** The tree's own digit of a key at a depth (5 bits, from the low end). */
const hasher = new HAMTHasher();
const digit = async (key: string, depth: number) => Number(((await hasher.hashKey(key, 0)) >> BigInt(5 * depth)) & 31n);

afterEach(() => vi.restoreAllMocks());

describe("Phase 1: changes survive storing and loading", () => {
  test("T1.1 3,000 entries, stored and reloaded every 100: all listed, all found by name", async () => {
    const net = new PortalNet();
    let t = open(net);
    for (let i = 0; i < 3000; i++) {
      await t.insert(name(i), fileRef(i));
      if (i % 100 === 99) t = await reload(net, t);
    }
    t = await reload(net, t);
    const keys = await keysOf(t);
    expect(new Set(keys).size).toBe(3000);
    expect(keys.length).toBe(3000);
    expect(await missingByName(t, keys)).toEqual([]);
  });

  for (const limit of [100, 1000]) test(`T1.1 40,000 entries, at most ${limit} per slot (100 is what folders use)`, async () => {
    const net = new PortalNet();
    let t = open(net, limit);
    for (let i = 0; i < 40000; i++) await t.insert(name(i), fileRef(i));
    t = await reload(net, t);
    const keys = await keysOf(t);
    expect(new Set(keys).size).toBe(40000);
    expect(await missingByName(t, keys)).toEqual([]);
  }, 60000);

  async function deepTree() {
    const net = new PortalNet();
    const t = open(net);
    for (let i = 0; i < 2000; i++) await t.insert(name(i), fileRef(i));
    return { net, t: await reload(net, t) };
  }

  test("T1.2 replacing entries below the first level", async () => {
    let { net, t } = await deepTree();
    for (let i = 0; i < 50; i++) await t.insert(name(i), fileRef(i, { size: 777_000 + i }));
    t = await reload(net, t);
    for (let i = 0; i < 50; i++) expect(((await t.get(name(i))) as any).size).toBe(777_000 + i);
    expect((await keysOf(t)).length).toBe(2000);
  });

  test("T1.3 deleting entries below the first level", async () => {
    let { net, t } = await deepTree();
    for (let i = 0; i < 50; i++) expect(await t.delete(name(i))).toBe(true);
    expect(await t.delete("f:never-there")).toBe(false);
    t = await reload(net, t);
    const keys = new Set(await keysOf(t));
    expect(keys.size).toBe(1950);
    for (let i = 0; i < 50; i++) expect(keys.has(name(i))).toBe(false);
  });

  test("T1.3b deleting everything leaves an empty tree that can be filled again", async () => {
    let { net, t } = await deepTree();
    for (let i = 0; i < 2000; i++) expect(await t.delete(name(i))).toBe(true);
    t = await reload(net, t);
    expect(await keysOf(t)).toEqual([]);
    await t.insert(name(1), fileRef(1));
    t = await reload(net, t);
    expect(await keysOf(t)).toEqual([name(1)]);
  });

  test("T1.4 a node whose first entry falls into slot 0: every entry is found by name after the split", async () => {
    const net = new PortalNet();
    // LIMIT + 1 names of one top-level slot; the first of them has digit 0 on the next level.
    const first: string[] = [];
    const rest: string[] = [];
    const slot = await digit(name(0), 0);
    for (let i = 0; first.length < 1 || rest.length < LIMIT + 4; i++) {
      if ((await digit(name(i), 0)) !== slot) continue;
      if ((await digit(name(i), 1)) === 0 && first.length === 0) first.push(name(i));
      else rest.push(name(i));
    }
    const other = name(1);
    expect(await digit(other, 0)).not.toBe(slot); // the root itself is not a single leaf
    let t = open(net);
    const all = [other, ...first, ...rest];
    // Push the root past its first split, so that the slot splits into a node of its own.
    const filler: string[] = [];
    for (let i = 100000; filler.length < LIMIT; i++) if ((await digit(name(i), 0)) !== slot) filler.push(name(i));
    for (const k of [...filler, ...all]) await t.insert(k, fileRef(1));
    t = await reload(net, t);
    expect(await missingByName(t, [...filler, ...all])).toEqual([]);
    expect((await keysOf(t)).length).toBe(filler.length + all.length);
  });

  // A limit of 2 makes the tree 3 to 4 levels deep, and the phases of growing and shrinking empty
  // whole nodes again: only this finds faults below the first level (advance review, AB-3).
  test("T1.9 random inserts, replacements, deletions and reloads agree with a plain map (10 seeds)", async () => {
    for (let seed = 1; seed <= 10; seed++) {
      const rnd = random(seed);
      const net = new PortalNet();
      const model = new Map<string, number>();
      let t = open(net, seed % 2 ? 2 : 4 + rnd(28));
      for (let op = 0; op < 3000; op++) {
        const growing = Math.floor(op / 750) % 2 === 0;
        const k = name(rnd(700));
        const what = rnd(10);
        if (what < (growing ? 7 : 2)) {
          const size = rnd(1_000_000);
          await t.insert(k, fileRef(1, { size }));
          model.set(k, size);
        } else if (what < 9) {
          expect(await t.delete(k)).toBe(model.delete(k));
        } else t = await reload(net, t);
      }
      t = await reload(net, t);
      const got = new Map<string, number>();
      for await (const [k, v] of t.entries()) {
        expect(got.has(k)).toBe(false);
        got.set(k, (v as any).size);
      }
      expect(got.size).toBe(model.size);
      expect([...got].sort()).toEqual([...model].sort());
      expect(await missingByName(t, model.keys())).toEqual([]);
      expect((t as any).count).toBe(model.size);
      if (seed % 2) expect(t.deepest).toBeGreaterThan(1);
    }
  }, 60000);
});

describe("Phase 1: storing", () => {
  const nodeCids = (bytes: Uint8Array): string[] => {
    const d = decodeS5(bytes);
    const node = d.get("root") ?? d;
    return (node.get("children") as any[]).filter((c) => c.get("type") === "node").map((c) => hex(c.get("cid").slice(-32)));
  };

  test("T1.5 changes upload nothing; a commit stores each changed node once, children before parents", async () => {
    const net = new PortalNet();
    let t: any = open(net, 4);
    for (let i = 0; i < 400; i++) await t.insert(name(i), fileRef(i));
    expect(net.uploads.length).toBe(0);
    net.beforeUpload = (bytes) => {
      for (const c of nodeCids(bytes)) expect(net.blobs.has(c)).toBe(true);
    };
    const listing = await store(t);
    for (const c of nodeCids(listing)) expect(net.blobs.has(c)).toBe(true);
    expect(new Set(net.uploads).size).toBe(net.uploads.length);

    // One change: only the nodes on its path.
    t = await HAMT.deserialise(listing, net as any);
    net.uploads.length = 0;
    await t.insert(name(5), fileRef(9999));
    await store(t);
    expect(net.uploads.length).toBeGreaterThan(0);
    expect(net.uploads.length).toBeLessThanOrEqual(await t.getDepth());
    // Nothing changed: nothing stored.
    net.uploads.length = 0;
    await store(t);
    expect(net.uploads.length).toBe(0);
  });

  test("T1.6 a failed upload fails the commit, nothing refers to what is not there, and the next one completes", async () => {
    const net = new PortalNet();
    const t: any = open(net, 4);
    for (let i = 0; i < 400; i++) await t.insert(name(i), fileRef(i));
    let n = 0;
    net.beforeUpload = (bytes) => {
      for (const c of nodeCids(bytes)) expect(net.blobs.has(c)).toBe(true);
      if (++n === 7) throw new Error("portal is busy");
    };
    await expect(t.commit()).rejects.toThrow("portal is busy");
    expect(() => t.serialise()).toThrow(/changes that are not stored/);
    const again = await reload(net, t);
    expect((await keysOf(again)).length).toBe(400);
    expect(await missingByName(again, Array.from({ length: 400 }, (_, i) => name(i)))).toEqual([]);
  });

  test("T1.6b a tree with changes that are not stored cannot be serialised", async () => {
    const net = new PortalNet();
    const t: any = open(net, 4);
    for (let i = 0; i < 400; i++) await t.insert(name(i), fileRef(i));
    expect(() => t.serialise()).toThrow(/changes that are not stored/);
    await t.commit();
    const u = await HAMT.deserialise(t.serialise(), net as any);
    await u.delete(name(3));
    expect(() => u.serialise()).toThrow(/changes that are not stored/);
  });

  test("T1.7 reading a tree does not change what it stores", async () => {
    const net = new PortalNet();
    const t = open(net, 4);
    for (let i = 0; i < 400; i++) await t.insert(name(i), fileRef(i));
    const bytes = await store(t);
    // A copy: decoded addresses are views into the given bytes, and would change them too.
    const again = await HAMT.deserialise(bytes.slice(), net as any);
    await keysOf(again);
    expect(hex(await store(again))).toBe(hex(bytes));
  });

  test("T1.8 the same entries in another order of arrival give the same bytes", async () => {
    const a = new PortalNet();
    const b = new PortalNet();
    const x = open(a, 1000);
    const y = open(b, 1000);
    for (let i = 0; i < 1500; i++) await x.insert(name(i), fileRef(i));
    for (let i = 1499; i >= 0; i--) await y.insert(name(i), fileRef(i));
    expect(hex(await store(x))).toBe(hex(await store(y)));
  });

  test("T1.10 entries with the same hash: no endless splitting", async () => {
    let calls = 0;
    const same = () => {
      if (++calls > 20000) throw new Error("endless splitting");
      return 0x1234567890abcdefn;
    };
    vi.spyOn(HAMTHasher.prototype as any, "hashKey").mockImplementation(async () => same());
    if ("hash" in HAMTHasher.prototype) vi.spyOn(HAMTHasher.prototype as any, "hash").mockImplementation(same);
    const net = new PortalNet();
    let t = open(net, 4);
    for (let i = 0; i < 12; i++) await t.insert(name(i), fileRef(i));
    t = await reload(net, t);
    expect((await keysOf(t)).sort()).toEqual(Array.from({ length: 12 }, (_, i) => name(i)).sort());
    expect(await missingByName(t, Array.from({ length: 12 }, (_, i) => name(i)))).toEqual([]);
    for (let i = 0; i < 12; i++) expect(await t.delete(name(i))).toBe(true);
    expect(await keysOf(await reload(net, t))).toEqual([]);
  });

  test("T1.11 slot 31: the slot bitmap is stored as a positive number, addresses with first byte 1e", async () => {
    const net = new PortalNet();
    const t = open(net, 4);
    for (let i = 0; i < 1000; i++) await t.insert(name(i), fileRef(i));
    const root = decodeS5(await store(t)).get("root");
    expect(root.get("bitmap")).toBe(0xffffffff);
    for (const c of root.get("children")) if (c.get("type") === "node") expect(c.get("cid")[0]).toBe(0x1e);
  });

  test("T1.13 (guard) a tree whose leaves do not fit the stored limit is read and changed correctly", async () => {
    const withLimit = (bytes: Uint8Array, limit: number) => {
      const d = decodeS5(bytes);
      d.get("config").set("maxInlineEntries", limit);
      return encodeS5(d);
    };
    for (const [built, claimed] of [[1000, 4], [4, 1000]]) {
      const net = new PortalNet();
      const t = open(net, built);
      for (let i = 0; i < 1200; i++) await t.insert(name(i), fileRef(i));
      let u = await HAMT.deserialise(withLimit(await store(t), claimed), net as any);
      expect((await keysOf(u)).length).toBe(1200);
      await u.insert("f:new", fileRef(1));
      await u.delete(name(7));
      u = await reload(net, u);
      const keys = await keysOf(u);
      expect(keys.length).toBe(1200);
      expect(await missingByName(u, keys)).toEqual([]);
    }
  });
});

describe("Phase 1: a stored tree that cannot be right is refused, never read as 'fewer entries'", () => {
  const cases: Record<string, (root: any) => void> = {
    "an entry in the wrong slot": (root) => {
      const leaves = root.get("children").filter((c: any) => c.get("type") === "leaf");
      leaves[0].get("entries").push(leaves[1].get("entries").pop());
    },
    "a slot without its child": (root) => root.get("children").pop(),
    "another depth": (root) => root.set("depth", 1),
    "no children at all": (root) => root.delete("children"),
  };
  for (const [what, damage] of Object.entries(cases)) {
    test(what, async () => {
      const net = new PortalNet();
      const t = open(net, 100);
      for (let i = 0; i < 200; i++) await t.insert(name(i), fileRef(i));
      const d = decodeS5(await store(t));
      damage(d.get("root"));
      const err = await HAMT.deserialise(encodeS5(d), { ...net, path: "home/big" } as any).catch((e) => e);
      expect(err).toMatchObject({ code: "S5_FOLDER_FORMAT", retryable: false, path: "home/big" });
    });
  }
});

describe("Phase 1: order and resuming", () => {
  const after = async (t: any, key: string | undefined, max: number) => {
    const out: string[] = [];
    for await (const [k] of t.entries(key)) {
      out.push(k);
      if (out.length >= max) break;
    }
    return out;
  };

  test("T1.14 the order does not depend on how the tree is split", async () => {
    const orders: string[][] = [];
    for (const limit of [4, 32, 1000]) {
      const net = new PortalNet();
      const t = open(net, limit);
      for (let i = 0; i < 1500; i++) await t.insert(name((i * 7) % 1500), fileRef(i));
      orders.push(await keysOf(await reload(net, t)));
    }
    expect(orders[1]).toEqual(orders[0]);
    expect(orders[2]).toEqual(orders[0]);
  });

  test("T1.15 resuming after a key, with additions, deletions and splits in between (20 seeds)", async () => {
    for (let seed = 1; seed <= 20; seed++) {
      const rnd = random(1000 + seed);
      const net = new PortalNet();
      let t: any = open(net, 4 + rnd(12));
      const stay = new Set<string>();
      const present = new Set<string>();
      for (let i = 0; i < 300; i++) {
        await t.insert(name(i), fileRef(i));
        present.add(name(i));
        if (i % 3 === 0) stay.add(name(i));
      }
      const seen: string[] = [];
      let last: string | undefined;
      let next = 1000;
      for (;;) {
        const page = await after(t, last, 1 + rnd(30));
        if (page.length === 0) break;
        seen.push(...page);
        last = page.at(-1)!;
        for (let c = 0; c < 15; c++) {
          const k = rnd(2) ? name(next++) : [...present][rnd(present.size)];
          if (present.has(k)) {
            if (stay.has(k)) continue;
            await t.delete(k); // also the key the next page resumes after
            present.delete(k);
          } else {
            await t.insert(k, fileRef(1));
            present.add(k);
          }
        }
        t = await reload(net, t);
        if (seen.length > 5000) throw new Error("paging does not end");
      }
      expect(new Set(seen).size).toBe(seen.length); // nothing twice
      expect([...stay].filter((k) => !seen.includes(k))).toEqual([]); // nothing missed
    }
  }, 60000);

  test("T1.16 reading everything loads up to 3 nodes ahead; reading a page loads only what it needs", async () => {
    const net = new PortalNet();
    const t: any = open(net, 4);
    for (let i = 0; i < 1500; i++) await t.insert(name(i), fileRef(i));
    const bytes = await store(t);
    const expected = await keysOf(t);
    let running = 0;
    let most = 0;
    const slow = {
      downloadBlobAsBytes: async (h: Uint8Array) => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 1 + (h[5] % 4)));
        running--;
        return net.downloadBlobAsBytes(h);
      },
    };
    const all: string[] = [];
    for await (const [k] of (await HAMT.deserialise(bytes, slow as any)).entries(undefined, 3)) all.push(k);
    expect(all).toEqual(expected);
    expect(most).toBeGreaterThan(1);
    expect(new Set(net.downloads).size).toBe(net.downloads.length);

    net.downloads.length = 0;
    expect((await after(await HAMT.deserialise(bytes, net as any), undefined, 10)).length).toBe(10);
    expect(net.downloads.length).toBeLessThanOrEqual(3);

    // One of the nodes ahead fails: the error comes when it is that node's turn, and is not lost.
    net.missing.add(net.downloads.at(-1)!);
    const broken = await HAMT.deserialise(bytes, net as any);
    await expect(keysOf({ entries: () => broken.entries(undefined, 3) })).rejects.toThrow("404");
  });

  // The portal policy takes two failures in a row for a busy portal and gives up. Uploads side by
  // side would turn one short interruption into two failures (finding of the code review).
  test("T1.17 commit uploads one node after the other", async () => {
    const net = new PortalNet();
    let running = 0;
    let most = 0;
    const slow = {
      uploadBlob: async (b: Blob) => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 1));
        running--;
        return net.uploadBlob(b);
      },
    };
    const t: any = await HAMT.fromEntries(slow as any, Array.from({ length: 500 }, (_, i) => [name(i), fileRef(i)] as any), { maxInlineEntries: 4 });
    await t.commit();
    expect(net.uploads.length).toBeGreaterThan(20);
    expect(most).toBe(1);
  });

  test("T1.18 what could not be read again is not stored: the save fails, before the listing exists", async () => {
    const net = new PortalNet();
    const t: any = open(net, 4);
    for (let i = 0; i < 50; i++) await t.insert(name(i), fileRef(i));
    await store(t);
    const hash = t.hasher.hash.bind(t.hasher);
    t.hasher.hash = (k: string, f: number) => (k === "f:odd" ? hash("f:other", f) : hash(k, f));
    await t.insert("f:odd", fileRef(1));
    t.hasher.hash = hash;
    await expect(store(t)).rejects.toThrow(/could not be read/);
    // Half an emoji: some decoders give it back unchanged, others do not. So it is refused everywhere.
    const u: any = open(net, 4);
    await u.insert("f:x\ud83d", fileRef(1));
    await expect(store(u)).rejects.toThrow(/could not be read/);
  });

  test("T1.19 names of every length and script survive storing", async () => {
    const rnd = random(77);
    const pools = [[0x20, 0x7e], [0xa0, 0x7ff], [0x800, 0xd7ff], [0xe000, 0xffff], [0x10000, 0x10ffff]];
    const keys = new Set<string>(["f:", "f:\ufeffbom", "f:\u0000", "d:/"]);
    for (let length = 1; length <= 300; length++) {
      for (let n = 0; n < 4; n++) {
        let key = n % 2 ? "f:" : "d:";
        for (let i = 0; i < length; i++) {
          const [from, to] = pools[n < 2 ? rnd(pools.length) : rnd(2)];
          key += String.fromCodePoint(from + rnd(to - from + 1));
        }
        keys.add(key);
      }
    }
    const net = new PortalNet();
    const entries = [...keys].map((k, i) => [k, k.startsWith("f:") ? fileRef(i) : dirRef(i)] as any);
    const back = await HAMT.deserialise(await store(await HAMT.fromEntries(net as any, entries, { maxInlineEntries: 20 })), net as any);
    for (const [k, v] of entries) expect(await back.get(k)).toEqual(v);
    expect(new Set(await keysOf(back))).toEqual(keys);
  });
});
