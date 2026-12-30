/**
 * What a stored file says must not become the prototype of the object `get` returns (security review
 * 2026-12-30). A CBOR map with the key `__proto__` gave an object on which `isAdmin` was true without
 * being a property of it.
 */
import { describe, expect, test } from "vitest";
import { FS5 } from "../../src/fs/fs5.js";
import { encodeS5 } from "../../src/fs/dirv1/cbor-config.js";
import { MockIdentity, RevisionCheckingMockAPI } from "./helpers/revision-mock.js";

describe("a stored map with the key __proto__", () => {
  test("comes back as an ordinary object with that key as a plain property", async () => {
    const fs = new FS5(new RevisionCheckingMockAPI() as any, new MockIdentity() as any);
    await fs.ensureIdentityInitialized();
    const stored = encodeS5(new Map<string, unknown>([
      ["name", "report"],
      ["__proto__", new Map<string, unknown>([["isAdmin", true], ["role", "owner"]])],
      ["nested", new Map<string, unknown>([["__proto__", new Map([["x", 1]])]])],
    ]));
    await fs.put("home/p/file.bin", stored, { mediaType: "application/cbor" });
    const got = await fs.get("home/p/file.bin");
    expect(got.name).toBe("report");
    expect(got.isAdmin).toBeUndefined();
    expect(got.role).toBeUndefined();
    expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(got.nested)).toBe(Object.prototype);
    expect(got.nested.x).toBeUndefined();
    expect(Object.keys(got).sort()).toEqual(["__proto__", "name", "nested"]);
    expect(JSON.parse(JSON.stringify(got)).__proto__).toEqual({ isAdmin: true, role: "owner" });
    expect(({} as any).isAdmin).toBeUndefined();
  });

  test("the same in a folder's header (the part that describes a large folder)", async () => {
    const { DirV1Serialiser } = await import("../../src/fs/dirv1/serialisation.js");
    const stored = new Map<string, unknown>([["__proto__", new Map([["isAdmin", true]])], ["type", "hamt"]]);
    const out = (DirV1Serialiser as any).stringKeyedMapsToObjects(stored);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out.isAdmin).toBeUndefined();
    expect(Object.keys(out).sort()).toEqual(["__proto__", "type"]);
    expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toEqual({ isAdmin: true });
  });
});
