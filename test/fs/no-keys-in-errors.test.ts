/**
 * No key in the text of an error or in a debug line (security review 2026-12-30).
 * `Directory "fs5://write:<root write key>@<root encryption key + public key>/…" does not exist` was
 * thrown by a plain `get` or `list` of a path with a missing folder: one such line in a console or an
 * error tracker gave away the whole file system for good. The words sdk-core reads stay as they were.
 */
import { describe, expect, test } from "vitest";
import createDebug from "debug";
import { FS5 } from "../../src/fs/fs5.js";
import { FS5Advanced } from "../../src/fs/fs5-advanced.js";
import { isS5PathNotFoundError } from "../../src/fs/errors.js";
import { deriveHashInt, deriveHashString } from "../../src/util/derive_hash.js";
import { base64UrlNoPaddingEncode } from "../../src/util/base64.js";
import { MockIdentity, RevisionCheckingMockAPI, hex } from "./helpers/revision-mock.js";

async function rejection(p: Promise<unknown>): Promise<any> {
  return p.then((v) => { throw new Error(`expected a rejection, got ${String(v)}`); }, (e) => e);
}
async function setUp() {
  const api = new RevisionCheckingMockAPI();
  const identity = new MockIdentity(77);
  const fs = new FS5(api as any, identity as any);
  await fs.ensureIdentityInitialized();
  const rootWrite = deriveHashInt(identity.fsRootKey, 1, api.crypto);
  const rootEncryption = deriveHashInt(rootWrite, 1, api.crypto);
  const homeWrite = deriveHashString(rootWrite, new TextEncoder().encode("home"), api.crypto);
  return { api, fs, rootWrite, rootEncryption, homeWrite };
}
/** Every form a key has been seen in: the address, hex, and the list of numbers a debug line prints. */
function formsOf(key: Uint8Array): string[] {
  return [
    base64UrlNoPaddingEncode(new Uint8Array([0, ...key])),
    base64UrlNoPaddingEncode(key),
    hex(key),
    Array.from(key.subarray(0, 8)).join(","),
  ];
}
function expectNoSecret(text: string, ...keys: Uint8Array[]) {
  expect(text).not.toMatch(/fs5:\/\/write:/);
  // A debug line prints bytes as a padded list of numbers over several lines: compare without spaces.
  const dense = text.replace(/\s+/g, "");
  for (const key of keys) for (const form of formsOf(key)) expect(dense.includes(form), form).toBe(false);
}

describe("the texts of errors", () => {
  test("a missing folder on the way: the path is named, no address and no key, the wording stays", async () => {
    const { fs, rootWrite, rootEncryption } = await setUp();
    const calls: Array<[string, Promise<unknown>]> = [
      ["home/nope/deeper/file.txt", fs.get("home/nope/deeper/file.txt")],
      ["home/nope/deeper", (async () => { for await (const _ of fs.list("home/nope/deeper")) void _; })()],
      ["home/nope/deeper/x", fs.getMetadata("home/nope/deeper/x")],
      ["home/nope", fs.getPublicDirectoryKey("home/nope")],
      ["home/does/not", fs.createDirectory("home/does/not", "x")],
      ["home/nope/deeper/x", new FS5Advanced(fs).pathToCID("home/nope/deeper/x")],
    ];
    for (const [path, call] of calls) {
      const err = await rejection(call);
      expectNoSecret(`${err.message}\n${err.stack}`, rootWrite, rootEncryption);
      expect(isS5PathNotFoundError(err), path).toBe(true);
      expect(err.message, path).toMatch(/^(Parent )?Directory (of )?"home\/[a-z/]*" does not exist$/);
    }
  });

  test("the folder that is missing is the one named", async () => {
    const { fs } = await setUp();
    expect((await rejection(fs.get("home/nope/x.txt"))).message).toBe('Directory "home/nope" does not exist');
    expect((await rejection(fs.get("home/nope/deeper/x.txt"))).message).toBe('Directory "home/nope" does not exist');
    await fs.put("home/there/a.txt", "x");
    expect((await rejection(fs.get("home/there/gone/x.txt"))).message).toBe('Directory "home/there/gone" does not exist');
  });
});

describe("the two rarer texts", () => {
  test("an account whose root was never written: `Parent Directory of …` names the path", async () => {
    const api = new RevisionCheckingMockAPI();
    const identity = new MockIdentity(78);
    const fs = new FS5(api as any, identity as any); // no ensureIdentityInitialized()
    const rootWrite = deriveHashInt(identity.fsRootKey, 1, api.crypto);
    const err = await rejection(fs.get("home/a.txt"));
    expectNoSecret(`${err.message}\n${err.stack}`, rootWrite, deriveHashInt(rootWrite, 1, api.crypto));
    expect(err.message).toBe('Parent Directory of "home" does not exist');
    expect(isS5PathNotFoundError(err)).toBe(true);
  });

  test("a folder that may only be read: `Missing write access for …` names the path, also in the debug line", async () => {
    const { fs, rootWrite, rootEncryption, homeWrite } = await setUp();
    const real = (fs as any).getKeySet.bind(fs);
    (fs as any).getKeySet = async (...args: any[]) => ({ ...(await real(...args)), writeKey: undefined });
    const lines: string[] = [];
    const before = { log: createDebug.log, names: createDebug.disable() };
    createDebug.enable("s5js:*");
    createDebug.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    let err: any;
    try {
      err = await rejection(fs.put("home/a.txt", "x"));
    } finally {
      createDebug.log = before.log;
      createDebug.enable(before.names);
    }
    expect(err.message).toBe('Missing write access for "home"');
    expectNoSecret(`${err.message}\n${err.stack}\n${lines.join("\n")}`, rootWrite, rootEncryption, homeWrite);
    expect(lines.join("\n")).toMatch(/Missing write access/);
  });
});

describe("debug lines", () => {
  test("with every s5js channel switched on, a save into a new folder prints no write key", async () => {
    const { fs, rootWrite, rootEncryption, homeWrite } = await setUp();
    const lines: string[] = [];
    const realLog = createDebug.log;
    const before = createDebug.disable();
    createDebug.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    createDebug.enable("s5js:*");
    try {
      await fs.put("home/docs/sub/a.txt", "x");
      await rejection(fs.get("home/nope/deeper/file.txt"));
    } finally {
      createDebug.disable();
      if (before) createDebug.enable(before);
      createDebug.log = realLog;
    }
    const docsWrite = deriveHashString(homeWrite, new TextEncoder().encode("docs"), fs["api"].crypto);
    expect(lines.length).toBeGreaterThan(10);
    expectNoSecret(lines.join("\n"), rootWrite, rootEncryption, homeWrite, docsWrite);
  });
});
