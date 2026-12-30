/**
 * `getThumbnail` hands out only what this library stores as a thumbnail (security review 2026-12-30).
 * Before, it returned whatever lay at `.thumbnails/<name>` with the type stored there: a page of
 * HTML came back as `text/html`, and a five-byte file holding a large number made it allocate that
 * many bytes.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ThumbnailGenerator } from "../../src/media/thumbnail/generator.js";
import { World, boot } from "./helpers/portal-net.js";

const THUMB = "a small picture";
const PATH = "home/pics/a.png";
const THUMB_PATH = "home/pics/.thumbnails/a.png";
const image = () => new Blob(["the image"], { type: "image/png" });

let w: World;
let made: number;
beforeEach(async () => {
  w = await boot();
  made = 0;
  vi.spyOn(ThumbnailGenerator, "generateThumbnail").mockImplementation(async () => {
    made++;
    return { blob: new Blob([THUMB], { type: "image/jpeg" }), width: 1, height: 1, processingTime: 0 } as any;
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await w.cold().putImage(PATH, image(), { extractMetadata: false });
  made = 0;
});
afterEach(() => vi.restoreAllMocks());

const planted: Array<[string, Uint8Array | string, string]> = [
  ["a page of HTML", "<script>alert(document.domain)</script>", "text/html"],
  ["an SVG with a script", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "image/svg+xml"],
  ["a large number", new Uint8Array([0x1a, 0x0b, 0xeb, 0xc2, 0x00]), "text/plain"], // CBOR 200,000,000
  ["an object with a length", '{"length":200000000}', "application/json"],
];

describe("something else stored where the thumbnail belongs", () => {
  test("the thumbnail the library stored itself comes back as it is, without making a new one", async () => {
    const blob = await w.cold().getThumbnail(PATH);
    expect({ text: await blob.text(), type: blob.type, made }).toEqual({ text: THUMB, type: "image/jpeg", made: 0 });
  });

  for (const [what, content, mediaType] of planted) {
    test(`${what} is not handed out: the thumbnail is made again from the image and replaces it`, async () => {
      await w.cold().put(THUMB_PATH, content, { mediaType });
      const blob = await w.cold().getThumbnail(PATH);
      expect(blob.size).toBe(THUMB.length);
      expect({ text: await blob.text(), type: blob.type, made }).toEqual({ text: THUMB, type: "image/jpeg", made: 1 });
      expect((await w.cold().getMetadata(THUMB_PATH))?.mediaType).toBe("image/jpeg");
      const again = await w.cold().getThumbnail(PATH);
      expect({ text: await again.text(), made }).toEqual({ text: THUMB, made: 1 });
    });
  }
});

describe("a thumbnail the app stored itself in another image format", () => {
  for (const mediaType of ["image/gif", "image/avif", "image/bmp"]) {
    test(`${mediaType} comes back as it is and is not replaced`, async () => {
      await w.cold().put(THUMB_PATH, new Uint8Array([71, 73, 70, 56]), { mediaType });
      const blob = await w.cold().getThumbnail(PATH);
      expect({ bytes: [...new Uint8Array(await blob.arrayBuffer())], type: blob.type, made }).toEqual({ bytes: [71, 73, 70, 56], type: mediaType, made: 0 });
      expect((await w.cold().getMetadata(THUMB_PATH))?.mediaType).toBe(mediaType);
    });
  }
});
