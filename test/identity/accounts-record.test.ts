/**
 * The portal-account record (beta.57, D2 + owner conditions K1–K8, K16, K17).
 *
 * During the 2026-10-02 503s an indexer that could not read its saved login re-registered on
 * every sign-in: the portal went from 69 to 2,497 accounts. Root cause: an unreadable record
 * (blob 404/timeout, or no peer to ask) read as "no accounts", so `registerAccount` registered a
 * new account and saved a record holding only it — overwriting the real one.
 *
 * Now an existing-but-unreadable record puts the instance into a DEGRADED state: startup still
 * succeeds, account writes refuse with `S5StorageServicesUnavailableError`, and a background
 * reload (back-off + jitter) brings it back. Nothing registers or overwrites on a guess.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { S5APIWithIdentity } from "../../src/identity/api.js";
import { MemoryLevelStore } from "../../src/kv/memory_level.js";
import { isS5StorageServicesUnavailableError } from "../../src/identity/errors.js";
import { FakeNetwork } from "./helpers/fake-portal.js";
import { FAST_RETRY, rejection, sleep, testIdentity, uniqueHost } from "./helpers/portal-harness.js";

const NO_ABSENCE_WORDING = /not found|does not exist|Path not found|same name/;
const RELOAD = { reloadBaseDelayMs: 40, reloadMaxDelayMs: 120 };

const open: S5APIWithIdentity[] = [];
afterEach(() => {
  for (const a of open.splice(0)) (a as any).close?.();
});

async function identityApi(net: FakeNetwork, opts: { hints?: string[]; strict?: boolean; authStore?: any } = {}) {
  const api = new S5APIWithIdentity(net.node(), await testIdentity(), opts.authStore ?? (await MemoryLevelStore.open()), {
    portalRetry: FAST_RETRY,
    blobMissCache: { unavailableTtlMs: 30, notFoundTtlMs: 30 },
    storageServices: { ...RELOAD, strict: opts.strict },
    portalHints: opts.hints,
  } as any);
  (api as any).httpClientCache = { fetch: net.fetch, FormData: globalThis.FormData };
  open.push(api);
  return api;
}

const url = (net: FakeNetwork, sub = "") => `https://${sub}${net.host}`;

/** Device A: a genuinely new identity registers on the portal and saves its record. */
async function existingUser(net: FakeNetwork) {
  const A = await identityApi(net);
  await A.initStorageServices();
  await A.registerAccount(url(net));
  expect(net.registrations).toBe(1);
  return A;
}

const status = (api: any) => api.storageServicesStatus;

describe("an unreadable account record never leads to registration (K1)", () => {
  test("T2.1 startup with an existing but unreadable record degrades instead of reading 'no accounts'", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    net.markAllBlobsUnavailable();

    const B = await identityApi(net); // another device / a restart
    await B.initStorageServices(); // resolves — degraded, not failed
    expect(status(B).state).toBe("unavailable");
    expect(isS5StorageServicesUnavailableError(status(B).error)).toBe(true);
    expect(net.registrations).toBe(1);
  });

  test("TK1 (the 69 → 2,497 incident) 100 sign-ins against an unreadable record register nothing", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    net.markAllBlobsUnavailable();
    const B = await identityApi(net);
    await B.initStorageServices();
    const writesBefore = net.registryWrites;

    for (let i = 0; i < 100; i++) {
      const err = await rejection(B.registerAccount(url(net)));
      expect(isS5StorageServicesUnavailableError(err)).toBe(true);
      expect(err.retryable).toBe(true);
      expect(err.message).not.toMatch(NO_ABSENCE_WORDING);
    }
    expect(net.registrations).toBe(1);
    expect(net.registryWrites).toBe(writesBefore);
  });

  test("T2.3 storePortalCredentials refuses too, writing nothing", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    net.markAllBlobsUnavailable();
    const B = await identityApi(net);
    await B.initStorageServices();
    const writesBefore = net.registryWrites;

    expect(isS5StorageServicesUnavailableError(
      await rejection(B.storePortalCredentials(url(net, "other."), "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "tok"))
    )).toBe(true);
    expect(net.registryWrites).toBe(writesBefore);
  });

  test("T2.4 (guard) a genuinely new identity registers and saves; another device then loads it", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    const C = await identityApi(net);
    await C.initStorageServices();
    expect(status(C).state).toBe("loaded");
    await expect(C.registerAccount(url(net))).rejects.toThrow("User already has an account on this service!");
    expect(net.registrations).toBe(1);
  });

  test("T2.5 no peer and no local entry: unavailable, never 'new identity'", async () => {
    const net = new FakeNetwork(uniqueHost());
    net.noPeers = true;
    const B = await identityApi(net);
    await B.initStorageServices();
    expect(status(B).state).toBe("unavailable");
    await rejection(B.registerAccount(url(net)));
    expect(net.registrations).toBe(0);
  });

  test("K1 a failed LOGIN never makes a host look account-less: the duplicate check reads the record", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    const B = await identityApi(net);
    net.busy = true; // login 503s during B's startup
    await B.initStorageServices();
    net.busy = false;
    await rejection(B.registerAccount(url(net)));
    expect(net.registrations).toBe(1);
  });

  test("T2.11 a silent peer is not taken as absence: the read is confirmed before concluding 'new'", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    net.silentReads = 2;
    const B = await identityApi(net);
    await B.initStorageServices();
    expect(status(B).state).toBe("loaded");
  });
});

describe("degraded mode (K2–K8)", () => {
  test("TK2/T2.7 the background reload brings it back; reloadStorageServices() joins an attempt in flight", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    net.markAllBlobsUnavailable();
    const B = await identityApi(net);
    await B.initStorageServices();
    expect(status(B).state).toBe("unavailable");

    net.restoreBlobs();
    await sleep(60); // past the remembered miss (a reload cannot bypass the portal's protection)
    const [s1, s2] = await Promise.all([B.reloadStorageServices(), B.reloadStorageServices()]);
    expect(s1.state).toBe("loaded");
    expect(s2.state).toBe("loaded");

    // ...and without a manual call, the loop alone recovers.
    const net2 = new FakeNetwork(uniqueHost());
    await existingUser(net2);
    net2.markAllBlobsUnavailable();
    const D = await identityApi(net2);
    await D.initStorageServices();
    net2.restoreBlobs();
    for (let i = 0; i < 40 && status(D).state !== "loaded"; i++) await sleep(25);
    expect(status(D).state).toBe("loaded");
  });

  test("TK3 status events on entering and leaving; exactly one log line each, none per retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const net = new FakeNetwork(uniqueHost());
      await existingUser(net);
      net.markAllBlobsUnavailable();
      const B = await identityApi(net);
      const events: string[] = [];
      (B as any).onStorageServicesStatusChange((s: any) => events.push(s.state));
      await B.initStorageServices();
      await sleep(300); // several failing background retries
      net.restoreBlobs();
      for (let i = 0; i < 40 && status(B).state !== "loaded"; i++) await sleep(25);

      expect(events).toEqual(["unavailable", "loaded"]);
      const ours = (spy: any) => spy.mock.calls.filter((c: any[]) => String(c[0]).includes("[s5.js]")).length;
      expect(ours(warn)).toBe(1);
      expect(ours(info)).toBe(1);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  test("TK5 strict callers fail fast at startup", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    net.markAllBlobsUnavailable();
    const B = await identityApi(net, { strict: true });
    expect(isS5StorageServicesUnavailableError(await rejection(B.initStorageServices()))).toBe(true);
  });

  test("TK6 while degraded, an upload with no portal throws the same typed error; a setPortalAuth portal still uploads", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    net.markAllBlobsUnavailable();
    const B = await identityApi(net);
    await B.initStorageServices();

    expect(isS5StorageServicesUnavailableError(await rejection(B.uploadBlob(new Blob(["x"]))))).toBe(true);
    B.setPortalAuth(url(net), "token");
    await expect(B.uploadBlob(new Blob(["x"]))).resolves.toBeDefined();
  });

  test("TK8 close() stops the background reload and later account calls reject", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    net.markAllBlobsUnavailable();
    const B = await identityApi(net);
    await B.initStorageServices();
    (B as any).close();
    const reads = net.registryReads;
    await sleep(300);
    expect(net.registryReads).toBe(reads);
    await rejection(B.registerAccount(url(net)));
    expect(net.registrations).toBe(1);
  });
});

describe("escape hatch and recovery paths (D2b–D2d, K16)", () => {
  test("T2.8 repairStorageServices writes an empty record only when every portal says 'not stored'", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    // Unconfirmed: the blob is merely unavailable ⇒ refuse, write nothing.
    net.markAllBlobsUnavailable();
    const B = await identityApi(net, { hints: [url(net)] });
    await B.initStorageServices();
    const writes = net.registryWrites;
    expect(await (B as any).repairStorageServices()).toMatchObject({ repaired: false, reason: "unconfirmed" });
    expect(net.registryWrites).toBe(writes);

    // Authoritative: every portal answered "not stored" ⇒ one write at revision + 1. Writing the
    // record needs a portal that takes uploads; a degraded device has none until given one.
    for (const d of net.blobs.keys()) net.notStored.add(d);
    B.setPortalAuth(url(net), "token");
    const res = await (B as any).repairStorageServices();
    expect(res).toMatchObject({ repaired: true });
    expect(net.registryWrites).toBe(writes + 1);
  });

  test("T2.9 portal hints let a fresh device read the record when P2P has no location for it", async () => {
    const net = new FakeNetwork(uniqueHost());
    await existingUser(net);
    net.p2pDown = true;

    const noHint = await identityApi(net);
    await noHint.initStorageServices();
    expect(status(noHint).state).toBe("unavailable");

    const hinted = await identityApi(net, { hints: [url(net)] });
    await hinted.initStorageServices();
    expect(status(hinted).state).toBe("loaded");
  });

  test("T2.10 a registration whose save fails is resumed — never registered twice, the seed survives", async () => {
    const net = new FakeNetwork(uniqueHost());
    const authStore = await MemoryLevelStore.open();
    const A = await identityApi(net, { authStore });
    await A.initStorageServices();
    net.failUploads = 1; // the record's save hits a 503

    await rejection(A.registerAccount(url(net)));
    expect(net.registrations).toBe(1);
    await sleep(FAST_RETRY.minCooldownMs + 50);
    await A.registerAccount(url(net)); // resumes: re-saves, does not register again
    expect(net.registrations).toBe(1);

    const C = await identityApi(net);
    await C.initStorageServices();
    expect(status(C).state).toBe("loaded");
    await expect(C.registerAccount(url(net))).rejects.toThrow("User already has an account on this service!");

    // The pending record is never stored in clear.
    const raw = await authStore.get(new TextEncoder().encode((A as any).pendingAccountsKey()));
    if (raw) expect(Buffer.from(raw).toString("latin1")).not.toMatch(/seed|"url"|https:/);
  });

  test("TK16 a register whose response was lost is completed by login on retry — no second account", async () => {
    const net = new FakeNetwork(uniqueHost());
    const A = await identityApi(net);
    await A.initStorageServices();
    net.dropRegisterResponse = true; // the portal registered; the client saw a network error

    await rejection(A.registerAccount(url(net)));
    expect(net.registrations).toBe(1);
    await sleep(FAST_RETRY.minCooldownMs + 50);
    await A.registerAccount(url(net));
    expect(net.registrations).toBe(1);
    expect(net.logins).toBeGreaterThan(0);
  });

  test("T2.6 a save conflict whose re-read fails throws instead of writing local-only state", async () => {
    const net = new FakeNetwork(uniqueHost());
    const A = await existingUser(net);
    const B = await identityApi(net);
    await B.initStorageServices();
    // B saves a newer record whose blob nobody can fetch; A then saves on its stale revision.
    net.markBlobsUnavailableFromNow();
    (B as any).accounts.accounts["x"] = { url: url(net, "x."), seed: "AAAA", createdAt: "now" };
    await (B as any).saveStorageServices();
    const writes = net.registryWrites;
    (A as any).accounts.accounts["y"] = { url: url(net, "y."), seed: "AAAA", createdAt: "now" };
    expect(isS5StorageServicesUnavailableError(await rejection((A as any).saveStorageServices()))).toBe(true);
    expect(net.registryWrites).toBe(writes);
  });
});

describe("code-review fixes (beta.57)", () => {
  test("CR1 a pending account whose re-save fails during a reload is kept (never pruned from memory alone)", async () => {
    const net = new FakeNetwork(uniqueHost());
    const authStore = await MemoryLevelStore.open();
    const A = await identityApi(net, { authStore });
    await A.initStorageServices();
    net.failUploads = 1; // the registration's own save fails ⇒ pending
    await rejection(A.registerAccount(url(net)));
    (A as any).close();

    await sleep(FAST_RETRY.minCooldownMs + 50);
    net.failUploads = 1; // the re-save during the next start-up fails too
    const B = await identityApi(net, { authStore });
    await B.initStorageServices();
    (B as any).close();

    await sleep(FAST_RETRY.minCooldownMs + 50);
    const C = await identityApi(net, { authStore }); // uploads work again
    await C.initStorageServices();
    const D = await identityApi(net); // another device: the account must be in the saved record
    await D.initStorageServices();
    await expect(D.registerAccount(url(net))).rejects.toThrow("User already has an account on this service!");
    expect(net.registrations).toBe(1);
  });

  test("CR5 a session-only portal from setPortalAuth does not block registering an account on it", async () => {
    const net = new FakeNetwork(uniqueHost());
    const A = await identityApi(net);
    await A.initStorageServices();
    A.setPortalAuth(url(net), "session-token");
    await A.registerAccount(url(net));
    expect(net.registrations).toBe(1);
  });

  test("CR7 concurrent account writes for different hosts both land in the saved record", async () => {
    const net = new FakeNetwork(uniqueHost());
    const A = await identityApi(net);
    await A.initStorageServices();
    const seed = (n: number) => Buffer.from(new Uint8Array(32).fill(n)).toString("base64url");
    await Promise.all([
      A.storePortalCredentials(url(net, "one."), seed(1), "t1"),
      A.storePortalCredentials(url(net, "two."), seed(2), "t2"),
    ]);
    const B = await identityApi(net, { authStore: (A as any).authStore }); // same device, cached logins
    await B.initStorageServices();
    await expect(B.storePortalCredentials(url(net, "one."), seed(9), "x")).rejects.toThrow("already has an account");
    await expect(B.storePortalCredentials(url(net, "two."), seed(9), "x")).rejects.toThrow("already has an account");
  });
});
