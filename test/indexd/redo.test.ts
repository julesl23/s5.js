import { describe, expect, test } from "vitest";
import type { DirV1, FileRef } from "../../src/fs/dirv1/types.js";
import { isLargeFolder } from "../../src/fs/large-folder.js";
import { compare, entriesOf, entryOf, plainHash, type EntryKey, type Ref } from "../../src/indexd/listing.js";
import { conflictCopyName, parseConflictCopyName, redo } from "../../src/indexd/redo.js";
import { hashOf, text } from "./helpers/core.js";
import { file, folder, PartStore, secret } from "./helpers/folders.js";

const day = (r: Ref) => ("link" in r ? 0 : (r.timestamp ?? 0)) * 1000;
const short = (content: string) => hashOf(text(content)).slice(0, 4);
const COPY = (content: string, name = "a", ext = ".txt") => `${name} (conflict 2025-12-21 ${short(content)})${ext}`;
const filler = (n: number): Array<[EntryKey, Ref]> => Array.from({ length: n }, (_, i) => [`f:fill-${i}`, file(`fill ${i}`)]);

/** Laptop's version and the phone's, both made from the base; then the laptop's changes put onto the phone's. */
async function meet(base: Array<[EntryKey, Ref]>, mine: Array<[EntryKey, Ref | undefined]>, theirs: Array<[EntryKey, Ref | undefined]>, sizes = { base: 0, mine: 0, theirs: 0 }) {
  const p = new PartStore();
  const b = await p.make(undefined, [...base, ...filler(sizes.base)]);
  // More entries on one side only, to bring that side over 1,000: they are changes of that side.
  const m = await p.make(b, [...mine, ...filler(sizes.mine).slice(sizes.base)]);
  const t = await p.make(b, [...theirs, ...filler(sizes.theirs).slice(sizes.base)]);
  const { changes } = await compare(b, m, p.parts);
  const r = await redo(changes, t, { parts: p.parts, day });
  const result = await p.make(t, [...r.set]);
  const listed: Record<string, string> = {};
  for await (const [k, ref] of entriesOf(result, p.parts)) if (!k.startsWith("f:fill-")) listed[k] = "link" in ref ? "folder" : plainHash(ref)!.slice(0, 6);
  return { r, listed, result, p, b, m, t };
}
const h = (s: string) => hashOf(text(s)).slice(0, 6);

describe("putting changes onto a newer version (D5.5)", () => {
  const F = file("old");
  const sizes = [["small", { base: 0, mine: 0, theirs: 0 }], ["all large", { base: 1200, mine: 1200, theirs: 1200 }], ["mine large", { base: 990, mine: 1005, theirs: 990 }], ["theirs large", { base: 990, mine: 990, theirs: 1005 }]] as const;
  for (const [name, size] of sizes) {
    // T5.11
    test(`every row of the table; folders ${name}`, async () => {
      const rows: Array<[string, Array<[EntryKey, Ref]>, Array<[EntryKey, Ref | undefined]>, Array<[EntryKey, Ref | undefined]>, Record<string, string>, Array<{ key: string; copy?: string }>]> = [
        ["added here", [], [["f:a.txt", file("mine")]], [["f:c.txt", file("c")]], { "f:a.txt": h("mine"), "f:c.txt": h("c") }, []],
        ["changed here", [["f:a.txt", F]], [["f:a.txt", file("mine")]], [], { "f:a.txt": h("mine") }, []],
        ["the same content on both", [["f:a.txt", F]], [["f:a.txt", file("new")]], [["f:a.txt", file("new", { timestamp: 5 })]], { "f:a.txt": h("new") }, []],
        ["changed on both", [["f:a.txt", F]], [["f:a.txt", file("mine")]], [["f:a.txt", file("theirs")]], { "f:a.txt": h("theirs"), [`f:${COPY("mine")}`]: h("mine") }, [{ key: "f:a.txt", copy: COPY("mine") }]],
        ["added on both", [], [["f:a.txt", file("mine")]], [["f:a.txt", file("theirs")]], { "f:a.txt": h("theirs"), [`f:${COPY("mine")}`]: h("mine") }, [{ key: "f:a.txt", copy: COPY("mine") }]],
        ["changed here, deleted there", [["f:a.txt", F]], [["f:a.txt", file("mine")]], [["f:a.txt", undefined]], { "f:a.txt": h("mine") }, []],
        ["deleted here", [["f:a.txt", F]], [["f:a.txt", undefined]], [["f:b.txt", file("b")]], { "f:b.txt": h("b") }, []],
        ["deleted on both", [["f:a.txt", F]], [["f:a.txt", undefined]], [["f:a.txt", undefined]], {}, []],
        ["deleted here, changed there", [["f:a.txt", F]], [["f:a.txt", undefined]], [["f:a.txt", file("theirs")]], { "f:a.txt": h("theirs") }, [{ key: "f:a.txt" }]],
        ["subfolder added on both", [], [["d:s", folder(1)]], [["d:s", folder(1)]], { "d:s": "folder" }, []],
        ["subfolder added here", [], [["d:s", folder(1)]], [["d:t", folder(2)]], { "d:s": "folder", "d:t": "folder" }, []],
        ["subfolder removed here", [["d:s", folder(1)]], [["d:s", undefined]], [], {}, []],
      ];
      for (const [row, base, mine, theirs, expected, conflicts] of rows) {
        const { r, listed, result } = await meet(base, mine, theirs, size);
        expect([row, listed]).toEqual([row, expected]);
        expect([row, r.conflicts]).toEqual([row, conflicts]);
        expect(isLargeFolder(result)).toBe(Math.max(size.mine, size.theirs) >= 1000);
      }
    });
  }

  test("only the content counts: a new time is no change, crossing 1,000 entries makes nothing a change", async () => {
    const p = new PartStore();
    const b = await p.make(undefined, [["f:a", file("x")], ...filler(998)]);
    const m = await p.make(b, [["f:a", file("x", { timestamp: 99 })], ["f:new", file("n")], ["f:new2", file("n2")]]);
    expect(isLargeFolder(b)).toBe(false);
    expect(isLargeFolder(m)).toBe(true);
    expect((await compare(b, m, p.parts)).changes.map((c) => c.key).sort()).toEqual(["f:new", "f:new2"]);
    // A media type counts only if both carry one.
    const bare = await p.make(undefined, [["f:a", file("x", { media_type: undefined })]]);
    const typed = await p.make(undefined, [["f:a", file("x", { media_type: "text/html" })]]);
    const other = await p.make(undefined, [["f:a", file("x", { media_type: "text/css" })]]);
    expect((await compare(bare, typed, p.parts)).changes).toEqual([]);
    expect((await compare(typed, other, p.parts)).changes).toHaveLength(1);
  });

  test("encrypted files: encrypted again with a new key is a change; two devices with the same text are not in conflict (R6-17)", async () => {
    const again = await meet([["f:a.txt", secret("text", 1)]], [["f:a.txt", secret("text", 2)]], []);
    const ref = (await entryOf(again.result, "f:a.txt", again.p.parts)) as FileRef;
    const e = ref.extra!.get("encryption");
    expect((e instanceof Map ? e.get("key") : e.key)[0]).toBe(2);
    const same = await meet([["f:a.txt", secret("text", 1)]], [["f:a.txt", secret("new", 2)]], [["f:a.txt", secret("new", 3)]]);
    expect(same.r.conflicts).toEqual([]);
    expect(Object.keys(same.listed)).toEqual(["f:a.txt"]);
    // T5.13: a copy keeps its key, also when it takes the folder over 1,000 entries.
    const both = await meet([["f:a.txt", secret("text", 1)]], [["f:a.txt", secret("mine", 2)]], [["f:a.txt", secret("theirs", 3)]], { base: 998, mine: 998, theirs: 998 });
    expect(isLargeFolder(both.result)).toBe(true); // 998, the file and its copy
    const copy = Object.keys(both.listed).find((k) => k.includes("(conflict"))!;
    const kept = ((await entryOf(both.result, copy, both.p.parts)) as FileRef).extra!.get("encryption");
    expect((kept instanceof Map ? kept.get("key") : kept.key)[0]).toBe(2);
  });

  test("equal parts of large folders are neither read nor needed (R6-26)", async () => {
    const p = new PartStore();
    const many = Array.from({ length: 20_000 }, (_, i): [EntryKey, Ref] => [`f:n${i}`, file(`c${i}`)]);
    const b = await p.make(undefined, many);
    const m = await p.make(b, [["f:n5", file("changed")]]);
    p.reads = [];
    const d = await compare(b, m, p.parts);
    expect(d.changes.map((c) => c.key)).toEqual(["f:n5"]);
    expect(p.reads.length).toBeLessThan(10);
    expect(p.blobs.size).toBeGreaterThan(30);
    expect(d.gone.length).toBe(d.added.length);
    for (const g of d.gone) expect(d.added).not.toContain(g);
  }, 30_000); // builds a folder of 20,000 entries

  test("a redo that is made twice gives one copy; other content of the same name gets a longer one", async () => {
    const first = await meet([["f:a.txt", F]], [["f:a.txt", file("mine")]], [["f:a.txt", file("theirs")]]);
    const { changes } = await compare(first.b, first.m, first.p.parts);
    const again = await redo(changes, first.result, { parts: first.p.parts, day });
    const twice = await first.p.make(first.result, [...again.set]);
    const names: string[] = [];
    for await (const [k] of entriesOf(twice, first.p.parts)) names.push(k);
    expect(names.sort()).toEqual([`f:${COPY("mine")}`, "f:a.txt"].sort());
  });
});

describe("the name of a conflict copy (OD7; fixed for ever)", () => {
  const HASH = "3f9c" + "0123456789abcdef".repeat(3) + "012345678901";
  // T5.13
  const golden: Array<[string, string, string]> = [
    ["a.txt", "a (conflict 2026-12-21 3f9c).txt", "a.txt"],
    ["noextension", "noextension (conflict 2026-12-21 3f9c)", "noextension"],
    [".env", ".env (conflict 2026-12-21 3f9c)", ".env"],
    ["a.b.tar.gz", "a.b.tar (conflict 2026-12-21 3f9c).gz", "a.b.tar.gz"],
    ["Grüße 🎄.md", "Grüße 🎄 (conflict 2026-12-21 3f9c).md", "Grüße 🎄.md"],
    ["two\nlines.txt", "two\nlines (conflict 2026-12-21 3f9c).txt", "two\nlines.txt"],
    ["ends.", "ends. (conflict 2026-12-21 3f9c)", "ends."],
    // A copy of a copy is named after the original.
    ["a (conflict 2026-12-01 aaaa).txt", "a (conflict 2026-12-21 3f9c).txt", "a.txt"],
  ];
  test("golden list; every name is recognised, and the original is given back", () => {
    for (const [name, copy, original] of golden) {
      expect(conflictCopyName(name, "2026-12-21", HASH, () => false)).toBe(copy);
      expect(parseConflictCopyName(copy)).toEqual({ originalName: original, date: "2026-12-21" });
    }
    const taken = new Set(["a (conflict 2026-12-21 3f9c).txt", "a (conflict 2026-12-21 3f9c0).txt"]);
    const longer = conflictCopyName("a.txt", "2026-12-21", HASH, (n) => taken.has(n));
    expect(longer).toBe("a (conflict 2026-12-21 3f9c01).txt");
    expect(parseConflictCopyName(longer)?.originalName).toBe("a.txt");
    for (const n of ["a.txt", "a (conflict).txt", "a (conflict 2026-12-21).txt", "(conflict 2026-12-21 3f9c).txt", "a (conflict 2026-12-21 3f9).txt"]) expect(parseConflictCopyName(n)).toBeUndefined();
  });
});
void ({} as DirV1);
