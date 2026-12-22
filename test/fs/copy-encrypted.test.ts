/**
 * Phase D: `copyDirectory` keeps encrypted files encrypted.
 *
 * Up to beta.57 it read a file (decrypted) and saved the content without asking for encryption, so
 * the copy lay on the portal readable for everyone who knows or finds its address.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { BatchOperations } from "../../src/fs/utils/batch.js";
import type { FileRef } from "../../src/fs/dirv1/types.js";
import { World, boot, hex, listAll, namesOf } from "./helpers/portal-net.js";
import { makeLarge, splitLikeBeta57 } from "./helpers/old-folder.js";

const ENCRYPT = { encryption: { algorithm: "xchacha20-poly1305" as const } };
const SECRET = "the secret text nobody else may read";

let w: World;
beforeEach(async () => {
  w = await boot();
});

const entryOf = async (path: string): Promise<FileRef> => {
  const at = path.lastIndexOf("/");
  const dir = await (w.cold() as any)._loadDirectory(path.slice(0, at));
  return (w.cold() as any)._getFileFromDirectory(dir, path.slice(at + 1));
};
/** Stored blobs in which this text can be read by anyone. */
const readable = (text: string) => [...w.net.blobs.values()].filter((b) => Buffer.from(b).includes(text)).length;
const keyIn = (ref: FileRef) => {
  const m = ref.extra!.get("encryption");
  return hex(new Uint8Array(m instanceof Map ? m.get("key") : m.key));
};
const copy = (options = {}) => new BatchOperations(w.cold()).copyDirectory("home/src", "home/copy", options);

/** Give a stored file other encryption details, as damage or a later release might. */
async function changeEncryption(path: string, change: (m: Map<string, any>) => void) {
  const at = path.lastIndexOf("/");
  const uri = await (w.fs as any)._preprocessLocalPath(path.slice(0, at));
  (await (w.fs as any).runTransactionOnDirectory(uri, async (dir: any) => {
    const m = dir.files.get(path.slice(at + 1)).extra.get("encryption");
    const details = m instanceof Map ? m : new Map(Object.entries(m));
    change(details);
    dir.files.get(path.slice(at + 1)).extra = new Map([["encryption", details]]);
    return dir;
  })).unwrap();
}

describe("Phase D: copyDirectory and encrypted files", () => {
  test("TD.1 the copy is encrypted with a key of its own, readable for its owner, and nowhere stored in the clear", async () => {
    await w.fs.put("home/src/secret.txt", SECRET, ENCRYPT);
    await w.fs.put("home/src/sub/deep.bin", new TextEncoder().encode(`${SECRET} (bytes)`), { ...ENCRYPT, mediaType: "application/x-mine" });
    const before = new Map(w.net.blobs);
    expect(await copy()).toMatchObject({ success: 3, failed: 0, errors: [] });

    expect(readable(SECRET)).toBe(0);
    expect(await w.cold().get("home/copy/secret.txt")).toBe(SECRET);
    expect(await w.cold().getMetadata("home/copy/sub/deep.bin")).toMatchObject({ mediaType: "application/x-mine", size: SECRET.length + 8 });
    // The key is stored in the folder, so nobody but its readers gets it; the copy must not share it.
    const keys = new Set<string>();
    for (const at of ["src", "copy"]) for (const f of ["secret.txt", "sub/deep.bin"]) keys.add(keyIn(await entryOf(`home/${at}/${f}`)));
    expect(keys.size).toBe(4);
    expect(hex((await entryOf("home/copy/secret.txt")).hash)).not.toBe(hex((await entryOf("home/src/secret.txt")).hash));
    // The originals are as they were.
    for (const [digest, bytes] of before) expect(w.net.blobs.get(digest)).toEqual(bytes);
    expect(await w.cold().get("home/src/secret.txt")).toBe(SECRET);
  });

  test("TD.2 without preserveMetadata as well; two copies have two keys; copies of copies stay encrypted", async () => {
    await w.fs.put("home/src/secret.txt", SECRET, ENCRYPT);
    await copy({ preserveMetadata: false });
    const first = keyIn(await entryOf("home/copy/secret.txt"));
    await copy({ preserveMetadata: false });
    expect(keyIn(await entryOf("home/copy/secret.txt"))).not.toBe(first);
    await new BatchOperations(w.cold()).copyDirectory("home/copy", "home/copy2");
    expect(await w.cold().get("home/copy2/secret.txt")).toBe(SECRET);
    expect(readable(SECRET)).toBe(0);
  });

  test("TD.3 plain files stay plain, and an encrypted file that they are copied over becomes one", async () => {
    await w.fs.put("home/src/plain.txt", "for everybody");
    await w.fs.put("home/copy/plain.txt", "old", ENCRYPT);
    await copy();
    expect((await entryOf("home/copy/plain.txt")).extra).toBeUndefined();
    expect(await w.cold().get("home/copy/plain.txt")).toBe("for everybody");
  });

  test("TD.4 from and into large folders", async () => {
    await makeLarge(w, "home/src", () => w.fs.put("home/src/secret.txt", SECRET, ENCRYPT));
    const result = await copy();
    expect(result).toMatchObject({ success: 1000, failed: 0 });
    expect(readable(SECRET)).toBe(0);
    expect(await w.cold().get("home/copy/secret.txt")).toBe(SECRET);
    expect((await entryOf("home/copy/p17.txt")).extra).toBeUndefined();
    expect((await listAll(w.cold(), "home/copy")).length).toBe(1000);
  }, 60000);

  for (const [what, prepare, message] of [
    ["whose key was lost under beta.57", async () => splitLikeBeta57(w, "home/src"), /key/],
    ["with an algorithm this release does not know", async () => changeEncryption("home/src/secret.txt", (m) => m.set("algorithm", "later")), /Unsupported encryption algorithm: later/],
    ["whose entry has no usable key", async () => changeEncryption("home/src/secret.txt", (m) => m.delete("key")), /encrypted.*key/i],
  ] as Array<[string, () => Promise<unknown>, RegExp]>) {
    test(`TD.5 a file ${what}: it fails with a clear error, nothing readable is stored, the other files are copied`, async () => {
      await w.fs.put("home/src/a.txt", "a");
      await w.fs.put("home/src/secret.txt", SECRET, ENCRYPT);
      await w.fs.put("home/src/z.txt", "z");
      await prepare();
      const result = await copy({ onError: "continue" });
      expect(result).toMatchObject({ success: 2, failed: 1 });
      expect(result.errors[0].path).toBe("home/src/secret.txt");
      expect(result.errors[0].error.message).toMatch(message);
      expect(await namesOf(w.cold(), "home/copy")).toEqual(["a.txt", "z.txt"]);
      // The default: stop at that file, and say so.
      const stopped = await copy();
      expect(stopped.failed).toBe(1);
      expect(stopped.errors[0].path).toBe("home/src/secret.txt");
    });
  }

  test("TD.6 the encryption itself fails: that file fails, and it is not stored without", async () => {
    await w.fs.put("home/src/secret.txt", SECRET, ENCRYPT);
    const encrypt = w.net.crypto.encryptXChaCha20Poly1305.bind(w.net.crypto);
    w.net.crypto.encryptXChaCha20Poly1305 = async (key, nonce, data) => {
      if (Buffer.from(data).includes(SECRET)) throw new Error("no encryption here");
      return encrypt(key, nonce, data);
    };
    const result = await copy({ onError: "continue" });
    expect(result).toMatchObject({ success: 0, failed: 1 });
    expect(readable(SECRET)).toBe(0);
    expect(await namesOf(w.cold(), "home/copy")).toEqual([]);
  });

  // Whatever the copy asks for about this file, the change comes between two of its questions.
  for (const question of [2, 3, 4]) {
    test(`TD.7 another tab replaces a plain file by an encrypted one during the copy (before look ${question}): never stored in the clear`, async () => {
      await w.fs.put("home/src/f.txt", "plain first");
      const c = w.cold();
      const load = (c as any)._loadDirectory.bind(c);
      let asked = 0;
      (c as any)._loadDirectory = async (path: string, o: any) => {
        if (path !== "home/src" || ++asked < question) return load(path, o);
        if (asked === question) await w.cold().put("home/src/f.txt", SECRET, ENCRYPT);
        return load(path, { ...o, fresh: true });
      };
      await new BatchOperations(c).copyDirectory("home/src", "home/copy");
      expect(readable(SECRET)).toBe(0);
      expect(["plain first", SECRET]).toContain(await w.cold().get("home/copy/f.txt"));
    });
  }
});

describe("copyDirectory: what else a copy must not change or do", () => {
  test("N5 a file without a stored media type: the copy gets none invented, and reads the same", async () => {
    await w.fs.put("home/src/note", "a text");
    await w.fs.put("home/src/known", "a text", { mediaType: "text/x-mine" });
    const uri = await (w.fs as any)._preprocessLocalPath("home/src");
    (await (w.fs as any).runTransactionOnDirectory(uri, async (dir: any) => {
      delete dir.files.get("note").media_type;
      return dir;
    })).unwrap();
    expect(await w.cold().get("home/src/note")).toBe("a text");
    await copy();
    expect(await w.cold().get("home/copy/note")).toBe("a text");
    expect((await entryOf("home/copy/note")).media_type).toBe("text/plain");
    expect((await entryOf("home/copy/known")).media_type).toBe("text/x-mine");
    await copy({ preserveMetadata: false });
    expect((await entryOf("home/copy/known")).media_type).toBe("text/plain");
  });

  for (const target of ["home/src/copy", "home/src/sub/copy", "/home//src/sub/", "home/src/new/deep"]) {
    test(`N9 a folder into its own subfolder ("${target}"): refused at once, nothing is written`, async () => {
      await w.fs.put("home/src/a.txt", "a");
      await w.fs.put("home/src/sub/b.txt", "b");
      const [uploads, sets] = [w.net.uploads.length, w.net.sets.length];
      for (const onError of ["stop", "continue"] as const) {
        for (const from of ["home/src", "/home/src/"]) {
          // Without the check this never ends: stop it after some rounds.
          w.net.beforeUpload = () => { if (w.net.uploads.length > uploads + 40) throw new Error("does not end"); };
          const e = await new BatchOperations(w.cold()).copyDirectory(from, target, { onError }).then(() => undefined, (x) => x);
          expect(e?.message).toMatch(/into itself/);
        }
      }
      expect([w.net.uploads.length, w.net.sets.length]).toEqual([uploads, sets]);
    });
  }

  test("N9 (guard) next to it, above it, a similar name, or only its own files: copied", async () => {
    await w.fs.put("home/src/a.txt", "a");
    await w.fs.put("home/src/sub/b.txt", "b");
    for (const target of ["home/src2", "home/src-copy/src"]) {
      expect(await new BatchOperations(w.cold()).copyDirectory("home/src", target)).toMatchObject({ failed: 0 });
      expect(await namesOf(w.cold(), target)).toEqual(["a.txt", "sub"]);
    }
    expect(await new BatchOperations(w.cold()).copyDirectory("home/src/sub", "home/src")).toMatchObject({ success: 1, failed: 0 });
    expect(await new BatchOperations(w.cold()).copyDirectory("home/src", "home/src/top", { recursive: false })).toMatchObject({ failed: 0 });
    expect(await w.cold().get("home/src/top/a.txt")).toBe("a");
  });
});
