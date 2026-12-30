/**
 * `s5.signOut()` (security review 2026-12-30). Signing in stores the user's keys and the portal's
 * login tokens on the device, unencrypted, so that the next start needs no phrase. Nothing ever
 * removed them: on a shared computer the next person was the previous user.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { S5 } from "../src/s5.js";
import { S5Node } from "../src/node/node.js";
import { JSCryptoImplementation } from "../src/api/crypto/js.js";
import { IDBStore } from "../src/kv/idb.js";
import { MemoryLevelStore } from "../src/kv/memory_level.js";
import { S5APIWithIdentity } from "../src/identity/api.js";
import type { KeyValueStore } from "../src/kv/kv.js";

const text = (s: string) => new TextEncoder().encode(s);
const IDENTITY = text("identity_main");
const TOKEN = text("identity_main_account_abc_auth_token");
const OTHER = text("something-else-kept-here");

afterEach(() => vi.restoreAllMocks());

async function signedIn(authStore: KeyValueStore): Promise<S5> {
  vi.spyOn(S5APIWithIdentity.prototype, "initStorageServices").mockResolvedValue(undefined as any);
  const crypto = new JSCryptoImplementation();
  const node = new S5Node(crypto);
  await node.init((name: string) => IDBStore.open(name));
  const s5: S5 = new (S5 as any)({ node, authStore, identity: undefined });
  await s5.recoverIdentityFromSeedPhrase(s5.generateSeedPhrase());
  await authStore.put(TOKEN, text("a-portal-token"));
  await authStore.put(OTHER, text("x"));
  return s5;
}
const holds = async (store: KeyValueStore) => ({
  identity: await store.contains(IDENTITY), token: await store.contains(TOKEN), other: await store.contains(OTHER),
});

describe("signOut", () => {
  test("in a browser's storage: the keys and tokens are gone, also for the next start", async () => {
    const name = "auth-sign-out-" + Math.random();
    const s5 = await signedIn(await IDBStore.open(name));
    expect(await holds(await IDBStore.open(name))).toEqual({ identity: true, token: true, other: true });
    expect(s5.hasIdentity).toBe(true);

    await s5.signOut();

    // What S5.create() looks at when the app starts again:
    expect(await holds(await IDBStore.open(name))).toEqual({ identity: false, token: false, other: false });
    expect(s5.hasIdentity).toBe(false);
  });

  test("in memory storage (Node): the same", async () => {
    const store = await MemoryLevelStore.open();
    const s5 = await signedIn(store);
    await s5.signOut();
    expect(await holds(store)).toEqual({ identity: false, token: false, other: false });
  });

  test("the instance is finished afterwards: no account calls, the connection is closed, a second call is harmless", async () => {
    const s5 = await signedIn(await MemoryLevelStore.open());
    const closed = vi.spyOn((s5 as any).node.p2p, "close");
    await s5.signOut();
    expect(closed).toHaveBeenCalled();
    await expect(s5.recoverIdentityFromSeedPhrase(s5.generateSeedPhrase())).rejects.toMatchObject({ code: "S5_CLOSED" });
    await expect(s5.signOut()).resolves.toBeUndefined();
    expect(() => s5.fs).not.toThrow();
    expect((s5 as any).identity).toBeUndefined();
    expect((s5 as any).apiWithIdentity).toBeUndefined();
  });

  test("works without anybody signed in, and still empties the storage", async () => {
    const store = await MemoryLevelStore.open();
    await store.put(IDENTITY, text("left by an earlier start"));
    const node = new S5Node(new JSCryptoImplementation());
    await node.init((name: string) => IDBStore.open(name));
    const s5: S5 = new (S5 as any)({ node, authStore: store, identity: undefined });
    await s5.signOut();
    expect(await store.contains(IDENTITY)).toBe(false);
  });

  test("what the device remembered of the user's folders is gone too", async () => {
    // The registry store holds, for every folder the user opened, its public key and the hash of its
    // listing; the listings of subfolders are not encrypted.
    const s5 = await signedIn(await MemoryLevelStore.open());
    const registryDB: KeyValueStore = (s5 as any).node.registry.db;
    const blobDB: KeyValueStore = (s5 as any).node.blobDB;
    await registryDB.put(text("a-folder"), text("its entry"));
    await blobDB.put(text("a-blob"), text("x"));
    await s5.signOut();
    expect(await registryDB.contains(text("a-folder"))).toBe(false);
    expect(await blobDB.contains(text("a-blob"))).toBe(false);
  });

  test("the file system of the signed-out user is not handed out again", async () => {
    const s5 = await signedIn(await MemoryLevelStore.open());
    const before = s5.fs;
    await s5.signOut();
    expect(s5.fs).not.toBe(before);
  });

  test("the accounts waiting to be saved are among the entries deleted one by one", async () => {
    const s5 = await signedIn(await MemoryLevelStore.open());
    const api = (s5 as any).apiWithIdentity;
    const keys: string[] = api.deviceKeys().map((k: Uint8Array) => new TextDecoder().decode(k));
    expect(keys).toContain(api.pendingAccountsKey());
  });

  describe("work that is still under way when the user signs out writes nothing back", () => {
    test("a sign-in that finishes afterwards: no identity on the device, none on the instance", async () => {
      const store = await MemoryLevelStore.open();
      const s5 = await signedIn(store);
      let release!: () => void;
      vi.spyOn(S5APIWithIdentity.prototype, "initStorageServices").mockImplementation(() => new Promise<void>((r) => (release = () => r())));
      const signingIn = s5.recoverIdentityFromSeedPhrase(s5.generateSeedPhrase());
      await new Promise((r) => setTimeout(r, 20));
      await s5.signOut();
      release();
      await expect(signingIn).rejects.toMatchObject({ code: "S5_CLOSED" });
      expect(await store.contains(IDENTITY)).toBe(false);
      expect(s5.hasIdentity).toBe(false);
      expect((s5 as any).apiWithIdentity).toBeUndefined();
    });

    test("whatever still holds the storage can read it but not write to it", async () => {
      const store = await MemoryLevelStore.open();
      const s5 = await signedIn(store);
      const held: KeyValueStore = (s5 as any).apiWithIdentity.authStore; // what a login under way would write its token to
      await s5.signOut();
      await expect(held.put(TOKEN, text("a token that arrives late"))).rejects.toMatchObject({ code: "S5_CLOSED" });
      if (held.putIfNewer) await expect(held.putIfNewer(TOKEN, text("late"), () => true)).rejects.toMatchObject({ code: "S5_CLOSED" });
      expect(await store.contains(TOKEN)).toBe(false);
      expect(await held.get(TOKEN)).toBeUndefined();
    });
  });

  test("a storage that can only delete single entries: the identity and the known tokens are deleted", async () => {
    const inner = await MemoryLevelStore.open();
    const store: KeyValueStore = {
      put: (k, v) => inner.put(k, v), get: (k) => inner.get(k), contains: (k) => inner.contains(k), delete: (k) => inner.delete(k),
    };
    const s5 = await signedIn(store);
    (s5 as any).apiWithIdentity.accountConfigs = { abc: {} };
    await s5.signOut();
    expect(await holds(store)).toEqual({ identity: false, token: false, other: true });
  });

  test("a storage that can remove nothing: says so, and nobody is signed in on this instance any more", async () => {
    const inner = await MemoryLevelStore.open();
    const store: KeyValueStore = { put: (k, v) => inner.put(k, v), get: (k) => inner.get(k), contains: (k) => inner.contains(k) };
    const s5 = await signedIn(store);
    await expect(s5.signOut()).rejects.toThrow(/cannot remove/i);
    expect(s5.hasIdentity).toBe(false);
    expect(await store.contains(IDENTITY)).toBe(true);
  });
});
