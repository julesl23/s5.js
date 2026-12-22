/**
 * Thumbnails of encrypted images are encrypted too. Up to beta.57 `putImage` and `getThumbnail`
 * stored them readable for everyone who knows or finds their address, next to an encrypted image.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ThumbnailGenerator } from "../../src/media/thumbnail/generator.js";
import { World, boot, hex, namesOf } from "./helpers/portal-net.js";

const ENCRYPT = { encryption: { algorithm: "xchacha20-poly1305" as const } };
const THUMB = "a small picture of the secret";
const image = () => new Blob(["the secret image"], { type: "image/png" });

let w: World;
beforeEach(async () => {
  w = await boot();
  vi.spyOn(ThumbnailGenerator, "generateThumbnail").mockImplementation(
    async () => ({ blob: new Blob([THUMB], { type: "image/jpeg" }), width: 1, height: 1, processingTime: 0 }) as any
  );
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** Every blob ever uploaded in which this text can be read. */
const readable = (text: string) => [...w.net.blobs.values()].filter((b) => Buffer.from(b).includes(text)).length;
const keyOfFile = async (dir: string, name: string) => {
  const c: any = w.cold();
  const m = (await c._getFileFromDirectory(await c._loadDirectory(dir), name))?.extra?.get("encryption");
  return m && hex(new Uint8Array(m instanceof Map ? m.get("key") : m.key));
};
const put = (options = {}) => w.cold().putImage("home/pics/a.png", image(), { extractMetadata: false, ...options });
const bytes = async (b: Blob) => ({ text: await b.text(), type: b.type });
const failFor = (text: string) => {
  const encrypt = w.net.crypto.encryptXChaCha20Poly1305.bind(w.net.crypto);
  w.net.crypto.encryptXChaCha20Poly1305 = async (key, nonce, data) => {
    if (Buffer.from(data).includes(text)) throw new Error("no encryption here");
    return encrypt(key, nonce, data);
  };
};

describe("N7 thumbnails of encrypted images", () => {
  for (const [what, key] of [["a key made by the library", undefined], ["a key of the app", new Uint8Array(32).fill(9)]] as const) {
    test(`putImage with ${what}: the thumbnail is encrypted with a key of its own and comes back`, async () => {
      const result = await put({ encryption: { ...ENCRYPT.encryption, ...(key ? { key } : {}) } });
      expect(result.thumbnailPath).toBe("home/pics/.thumbnails/a.png");
      expect(readable(THUMB) + readable("the secret image")).toBe(0);
      const [forImage, forThumb] = [await keyOfFile("home/pics", "a.png"), await keyOfFile("home/pics/.thumbnails", "a.png")];
      expect(forThumb).toMatch(/^[0-9a-f]{64}$/);
      expect(forThumb).not.toBe(forImage);
      expect(await bytes(await w.cold().getThumbnail("home/pics/a.png"))).toEqual({ text: THUMB, type: "image/jpeg" });
    });
  }

  test("getThumbnail that creates it later: encrypted, stored once, and comes back", async () => {
    await put({ ...ENCRYPT, generateThumbnail: false });
    expect(await bytes(await w.cold().getThumbnail("home/pics/a.png"))).toEqual({ text: THUMB, type: "image/jpeg" });
    expect(readable(THUMB)).toBe(0);
    expect(await keyOfFile("home/pics/.thumbnails", "a.png")).toMatch(/^[0-9a-f]{64}$/);
    expect(await bytes(await w.cold().getThumbnail("home/pics/a.png"))).toEqual({ text: THUMB, type: "image/jpeg" });
    expect(ThumbnailGenerator.generateThumbnail).toHaveBeenCalledTimes(1);
    expect((await w.cold().getMetadata("home/pics/a.png"))!.mediaType).toBe("image/png");
  });

  test("the thumbnail cannot be encrypted: it is not stored; the image is, and getThumbnail still returns one", async () => {
    failFor(THUMB);
    const result = await put(ENCRYPT);
    expect(result.thumbnailPath).toBeUndefined();
    expect(await bytes(await w.cold().getThumbnail("home/pics/a.png"))).toEqual({ text: THUMB, type: "image/jpeg" });
    expect(readable(THUMB)).toBe(0);
    expect(await namesOf(w.cold(), "home/pics")).toEqual(["a.png"]);
  });

  test("another tab replaces a plain image by an encrypted one while getThumbnail runs: never stored in the clear", async () => {
    for (const question of [1, 2, 3, 4, 5]) {
      w = await boot();
      await w.fs.putImage("home/pics/a.png", new Blob(["a plain image"], { type: "image/png" }), { extractMetadata: false, generateThumbnail: false });
      vi.mocked(ThumbnailGenerator.generateThumbnail).mockImplementation(
        async (blob: Blob) => ({ blob: new Blob([`thumb of ${await blob.text()}`], { type: "image/jpeg" }), width: 1, height: 1, processingTime: 0 }) as any
      );
      const c: any = w.cold();
      const load = c._loadDirectory.bind(c);
      let asked = 0;
      c._loadDirectory = async (path: string, o: any) => {
        if (path !== "home/pics" || ++asked < question) return load(path, o);
        if (asked === question) await w.cold().putImage("home/pics/a.png", image(), { ...ENCRYPT, extractMetadata: false, generateThumbnail: false });
        return load(path, { ...o, fresh: true });
      };
      await c.getThumbnail("home/pics/a.png");
      expect(readable("thumb of the secret image")).toBe(0);
    }
  });

  test("(guard) plain images keep plain thumbnails; a gallery does not ask for encryption", async () => {
    await put();
    expect(readable(THUMB)).toBe(1);
    expect(await keyOfFile("home/pics/.thumbnails", "a.png")).toBeUndefined();
    await w.fs.delete("home/pics/.thumbnails/a.png");
    await w.cold().getThumbnail("home/pics/a.png");
    expect(await keyOfFile("home/pics/.thumbnails", "a.png")).toBeUndefined();
  });

  test("a readable thumbnail from an earlier release: deleted and asked for again, it is stored encrypted", async () => {
    await put({ ...ENCRYPT, generateThumbnail: false });
    await w.fs.put("home/pics/.thumbnails/a.png", new TextEncoder().encode(THUMB), { mediaType: "image/jpeg" });
    await w.cold().getThumbnail("home/pics/a.png");
    expect(await keyOfFile("home/pics/.thumbnails", "a.png")).toBeUndefined(); // as the release notes say
    expect(await w.cold().delete("home/pics/.thumbnails/a.png")).toBe(true);
    await w.cold().getThumbnail("home/pics/a.png");
    expect(await keyOfFile("home/pics/.thumbnails", "a.png")).toMatch(/^[0-9a-f]{64}$/);
  });
});
