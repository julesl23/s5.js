import { describe, test, expect } from "vitest";
import * as full from "../../src/index.js";
import * as core from "../../src/exports/core.js";
import * as advanced from "../../src/exports/advanced.js";
import * as indexd from "../../src/exports/indexd.js";

/**
 * Every typed error documented in docs/API.md must be importable, with its guard, from every
 * entry point that can raise it. beta.57 first documented `S5AbortError` without exporting it.
 */
const ERRORS = [
  "S5PortalError",
  "S5BlobUnavailableError",
  "S5BlobNotFoundError",
  "S5StorageServicesUnavailableError",
  "S5AbortError",
  "S5DirectoryLoadError",
  "S5RegistryUnavailableError",
  "S5EncryptedFileError",
];

const ENTRY_POINTS: Array<[string, Record<string, unknown>]> = [
  ["@julesl23/s5js", full],
  ["@julesl23/s5js/core", core],
  ["@julesl23/s5js/advanced", advanced],
];

describe("public error exports", () => {
  for (const [name, entry] of ENTRY_POINTS) {
    test(`${name} exports every documented error and its guard`, () => {
      const missing = [...ERRORS.flatMap((e) => [e, `is${e}`]), "isS5PathNotFoundError"].filter(
        (e) => typeof entry[e] !== "function"
      );
      expect(missing).toEqual([]);
    });
  }

  // T5.10
  test("@julesl23/s5js/indexd exports its errors, their guards and the calls an app needs; the other entries do not", () => {
    const names = ["StorageFull", "AppLimit", "Approval", "Environment", "Unsupported", "WriteConflict", "LocalStorage", "WaitingLimit", "AccountEmptied", "UpdateRequired", "WaitingChanges", "Closed"].map((n) => `S5Indexd${n}Error`).concat("S5IndexerUnavailableError");
    const entry = indexd as Record<string, unknown>;
    for (const n of names.flatMap((e) => [e, `is${e}`])) {
      expect([n, typeof entry[n]]).toEqual([n, "function"]);
      for (const [, other] of ENTRY_POINTS) expect(other[n]).toBeUndefined();
    }
    for (const n of ["S5Indexd", "generateAppId", "directoryStore", "parseConflictCopyName"]) expect(typeof entry[n]).toBe("function");
    expect(entry.connectWith).toBeUndefined();
    expect(entry.PortError).toBeUndefined();
  });

  test("large files: the calls exist on fs, their types from every entry point, and the inner parts stay inside", async () => {
    for (const [, entry] of ENTRY_POINTS) {
      const { prototype } = entry.FS5 as { prototype: Record<string, unknown> };
      for (const m of ["uploadFileEncrypted", "openFileEncrypted", "forgetUpload"]) expect(typeof prototype[m]).toBe("function");
      for (const inner of ["sendAll", "encryptChunks", "UploadProgress"]) expect(entry[inner]).toBeUndefined();
    }
    const typesFromEveryEntryPoint: [
      full.UploadFileOptions, core.UploadFileProgress, advanced.UploadedFile, full.EncryptedFile, core.OpenFileOptions, advanced.S5EncryptedFileReason
    ] | undefined = undefined;
    expect(typesFromEveryEntryPoint).toBeUndefined();
  });

  test("an abort is recognised by the exported class and guard from every entry point", async () => {
    const controller = new AbortController();
    const reason = new Error("signed out");
    controller.abort(reason);
    const error: any = await full.S5.create({ initialPeers: [], signal: controller.signal }).catch((e) => e);

    for (const [, entry] of ENTRY_POINTS) {
      expect(error).toBeInstanceOf(entry.S5AbortError as any);
      expect((entry.isS5AbortError as any)(error)).toBe(true);
      expect((entry.isS5AbortError as any)(new Error("other"))).toBe(false);
    }
    expect(error.code).toBe("S5_ABORTED");
    expect(error.name).toBe("AbortError");
    expect(error.cause).toBe(reason);
  });
});
