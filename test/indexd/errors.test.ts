import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import * as entry from "../../src/exports/indexd.js";
import { PortError, classifyFailure, publicError } from "../../src/indexd/errors.js";

const BANNED = /not found|does not exist|Path not found|same name/i;

describe("typed errors (D9, B4)", () => {
  // T1.3: sdk-core reads these words as certain absence.
  test("no string in the indexd backend can be read as certain absence", () => {
    const dir = join(import.meta.dirname, "../../src/indexd");
    for (const file of readdirSync(dir)) {
      const code = readFileSync(join(dir, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
      const strings = [...code.matchAll(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|'(?:[^'\\\n]|\\.)*'/g)].map((m) => m[0]);
      expect(strings.filter((s) => BANNED.test(s)), file).toEqual([]);
    }
  });

  // T1.4
  test("failures are recognised by the texts of indexd and the SDK, in both notations", () => {
    const api = (status: string, text: string) => `app client error: indexd responded with an error: ${status}: ${text}`;
    const cases: Array<[string, string]> = [
      ["upload error: api error: client error: indexd responded with an error: 403 Forbidden: app storage limit exceeded", "app-full"],
      [api("403 Forbidden", "account storage limit exceeded"), "account-full"],
      ['app error: Client(Api(403, "account storage limit exceeded\\n"))', "account-full"],
      [api("403 Forbidden", "key has no remaining uses"), "app-limit"],
      [api("403 Forbidden", "something new"), "forbidden"],
      [api("401 Unauthorized", "unknown account"), "withdrawn"],
      [api("401 Unauthorized", 'invalid signature for "GET" host "sia.storage/objects"'), "clock"],
      [api("401 Unauthorized", "something new"), "refused"],
      [api("404 Not Found", "object not found"), "gone"],
      ['app error: Client(Api(404, "x"))', "gone"],
      [api("451 Unavailable For Legal Reasons", "object is held"), "held"],
      ["client error: user rejected connection request", "rejected"],
      ["request expired", "expired"],
      [api("500 Internal Server Error", "internal error"), "unavailable"],
      [api("429 Too Many Requests", "too many requests"), "unavailable"],
      ["app client error: http error: error sending request", "unavailable"],
      ["upload error: not enough shards: 3/12", "unavailable"],
    ];
    for (const [text, kind] of cases) expect([text, classifyFailure(new Error(text)).kind]).toEqual([text, kind]);
    expect(classifyFailure("a plain string").kind).toBe("unavailable");
  });

  test("the public error carries the indexer's text in a field, never in its message", () => {
    const expected: Record<string, [string, boolean]> = {
      "app-full": ["S5_INDEXD_STORAGE_FULL", false], "account-full": ["S5_INDEXD_STORAGE_FULL", false], "app-limit": ["S5_INDEXD_APP_LIMIT", false],
      withdrawn: ["S5_INDEXD_APPROVAL", false], refused: ["S5_INDEXD_APPROVAL", false], rejected: ["S5_INDEXD_APPROVAL", false], expired: ["S5_INDEXD_APPROVAL", false],
      clock: ["S5_INDEXD_ENVIRONMENT", false], gone: ["S5_INDEXER_UNAVAILABLE", true], held: ["S5_INDEXER_UNAVAILABLE", true], forbidden: ["S5_INDEXER_UNAVAILABLE", true], unavailable: ["S5_INDEXER_UNAVAILABLE", true],
    };
    for (const [kind, [code, retryable]] of Object.entries(expected)) {
      const e = publicError(new PortError(kind as any, "SECRET object not found")) as any;
      expect([kind, e.code, e.retryable, e.indexerText]).toEqual([kind, code, retryable, "SECRET object not found"]);
      expect(e.message).not.toMatch(BANNED);
      expect(e.message).not.toContain("SECRET");
    }
  });

  // T5.10 for this entry point; the shared list is in test/exports/error-exports.test.ts
  test("every error class of the backend is exported with its guard, and each guard knows only its own", () => {
    const classes = Object.keys(entry).filter((k) => /^S5Index.*Error$/.test(k));
    expect(classes).toHaveLength(13);
    const samples = [
      new entry.S5IndexdStorageFullError({ scope: "app" }), new entry.S5IndexdAppLimitError(), new entry.S5IndexdApprovalError("withdrawn"), new entry.S5IndexerUnavailableError(),
      new entry.S5IndexdEnvironmentError("clock"), new entry.S5IndexdUnsupportedError("x"), new entry.S5IndexdWriteConflictError(), new entry.S5IndexdLocalStorageError("full"),
      new entry.S5IndexdWaitingLimitError({ waitingBytes: 1, limitBytes: 2, neededBytes: 3 }), new entry.S5IndexdAccountEmptiedError(), new entry.S5IndexdUpdateRequiredError("newer-tab"),
      new entry.S5IndexdWaitingChangesError(1, 2), new entry.S5IndexdClosedError(),
    ];
    expect(samples.map((s) => s.name).sort()).toEqual([...classes].sort());
    expect(new Set(samples.map((s) => s.code)).size).toBe(samples.length);
    for (const s of samples) {
      expect(s.message).not.toMatch(BANNED);
      for (const c of classes) expect([c, (entry as any)[`is${c}`](s)]).toEqual([c, c === s.name]);
    }
    expect(new entry.S5IndexdUpdateRequiredError("newer-tab").saved).toBe(false);
    expect(new entry.S5IndexdUpdateRequiredError("newer-release").saved).toBeUndefined();
  });
});

/** Texts as sia.storage and the SDK 0.2.0 gave them in Node on 2026-12-30 (Q6, prototypes/indexd-phase0). */
describe("what the real service says", () => {
  test.each([
    ["app error: Api(401, \"invalid signature for \\\"GET\\\" host \\\"sia.storage/account\\\"\\n\")", "clock"],
    ["app client error: indexd responded with an error: 401 Unauthorized: invalid signature for \"GET\" host \"sia.storage/objects\"\n", "clock"],
    ["app error: Client(Api(401, \"invalid signature for \\\"POST\\\" host \\\"sia.storage/objects\\\"\\n\"))", "clock"],
    ["api error: indexd responded with an error: 401 Unauthorized: invalid signature for \"POST\" host \"sia.storage/slabs\"\n", "clock"],
    // This device's clock is more than 5 minutes ahead: everything works except uploads.
    ["api error: indexd responded with an error: 400 Bad Request: invalid slab pin params: slab 0: sector 0 invalid: slab upload time is in the future (max 5m0s ahead)\n", "clock"],
    ["app error: Api(404, \"object not found\\n\")", "gone"],
    ["request expired", "expired"],
    ["client error: user rejected connection request", "rejected"],
    ["client error: indexd responded with an error: 403 Forbidden: key has no remaining uses\n", "app-limit"],
    // The user has removed the app: an open connection, and approving again too early.
    ["app error: Api(401, \"account not found\\n\")", "withdrawn"],
    ["app client error: indexd responded with an error: 401 Unauthorized: account not found\n", "withdrawn"],
    ["client error: indexd responded with an error: 401 Unauthorized: unknown account\n", "withdrawn"],
    ["queue error: no more hosts available", "unavailable"],
    ["client error: http error: error sending request for url (https://sia.storage/auth/check?sv=1&sc=abc&ss=def)", "unavailable"],
  ])("%s", (text, kind) => { expect(classifyFailure(new Error(text)).kind).toBe(kind); });

  test("a signed address does not reach the app: only its path is left", () => {
    const e: any = publicError(classifyFailure(new Error("client error: http error: error sending request for url (https://sia.storage/auth/check?sv=1798669000&sc=moW4sHH67-pPg%3D&ss=Tayo8VMA%3D%3D) and HTTPS://x.example/a?b=secret#c")));
    expect(e.indexerText).toBe("client error: http error: error sending request for url (https://sia.storage/auth/check) and HTTPS://x.example/a");
    expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).not.toMatch(/ss=|moW4|secret/);
  });
});
