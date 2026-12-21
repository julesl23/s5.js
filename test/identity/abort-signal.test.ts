/**
 * Caller cancellation (beta.57, D4a + K13–K17).
 *
 * Callers could only race these calls against a timer while the request carried on. Now:
 *  - `{ signal }` stops the in-flight request itself (the fetch's own signal fires);
 *  - the rejection is recognisable: `S5AbortError` (`name: 'AbortError'`, `cause` = the
 *    signal's reason); reads are `retryable: true`, writes carry `outcome: 'unknown'`;
 *  - an abort counts as a transient failure in the portal's back-off state (the portal keeps
 *    working on an abandoned request), so it is never followed by an immediate re-send;
 *  - one signal per call: aborting one caller never cancels another caller's shared work;
 *  - an aborted recover leaves nothing behind.
 */
import { getEventListeners } from "node:events";
import { afterEach, describe, expect, test } from "vitest";
import { isS5AbortError } from "../../src/identity/errors.js";
import { FakeNetwork } from "./helpers/fake-portal.js";
import { makeApi, rejection, scriptedFetch, sleep, uniqueHost, FAST_RETRY } from "./helpers/portal-harness.js";

const reasonOf = (s: AbortSignal) => s.reason;

describe("AbortSignal on the network primitives", () => {
  test("T4.5 an aborted upload stops the in-flight request and rejects with a recognisable write abort", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ hang: true }]);
    const api = await makeApi({ host, fetch: s.fetch });
    const ac = new AbortController();

    const p = (api.uploadBlob as any)(new Blob(["x"]), { signal: ac.signal });
    await sleep(20);
    ac.abort(new Error("user signed out"));
    const err = await rejection(p);

    expect(s.requests[0].signal?.aborted).toBe(true); // the request itself was cancelled
    expect(isS5AbortError(err)).toBe(true);
    expect(err.name).toBe("AbortError");
    expect(err.cause).toBe(reasonOf(ac.signal));
    expect(err.outcome).toBe("unknown");
  });

  test("T4.5b an already-aborted signal sends nothing", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ status: 200 }]);
    const api = await makeApi({ host, fetch: s.fetch });
    const ac = new AbortController();
    ac.abort();
    expect(isS5AbortError(await rejection((api.uploadBlob as any)(new Blob(["x"]), { signal: ac.signal })))).toBe(true);
    expect(isS5AbortError(await rejection((api.downloadBlobAsBytes as any)(new Uint8Array(33).fill(1), { signal: ac.signal })))).toBe(true);
    expect(s.requests).toHaveLength(0);
  });

  test("T4.5c an aborted download stops the P2P wait, never reaches the portal, and is a retryable read", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ status: 200 }]);
    let p2pSignal: AbortSignal | undefined;
    const api = await makeApi({
      host,
      fetch: s.fetch,
      node: {
        downloadBlobAsBytes: (_h: Uint8Array, opts?: any) =>
          new Promise((_, reject) => {
            p2pSignal = opts?.signal;
            opts?.signal?.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
          }),
      },
    });
    const ac = new AbortController();
    const p = (api.downloadBlobAsBytes as any)(new Uint8Array(33).fill(2), { signal: ac.signal });
    await sleep(20);
    ac.abort();
    const err = await rejection(p);
    expect(p2pSignal?.aborted).toBe(true);
    expect(s.requests).toHaveLength(0);
    expect(isS5AbortError(err)).toBe(true);
    expect(err.retryable).toBe(true);
  });

  test("T4.6 after the call settles, the caller's signal holds no listeners from us", async () => {
    const host = uniqueHost();
    const bytes = new TextEncoder().encode("ok");
    const { uploadOk } = await import("./helpers/portal-harness.js");
    const s = scriptedFetch([await uploadOk(bytes)]);
    const api = await makeApi({ host, fetch: s.fetch });
    const ac = new AbortController(); // a long-lived, app-wide signal
    for (let i = 0; i < 20; i++) await (api.uploadBlob as any)(new Blob([bytes]), { signal: ac.signal });
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
  });

  test("TK14 an abort counts as a transient portal failure: two in a row enter the cool-down", async () => {
    const host = uniqueHost();
    const s = scriptedFetch([{ hang: true }]);
    const api = await makeApi({ host, fetch: s.fetch });
    for (let i = 0; i < 2; i++) {
      const ac = new AbortController();
      const p = (api.uploadBlob as any)(new Blob(["x"]), { signal: ac.signal });
      await sleep(10);
      ac.abort();
      await rejection(p);
    }
    const err = await rejection(api.uploadBlob(new Blob(["x"])));
    expect(err).toMatchObject({ reason: "busy" });
    expect(s.requests).toHaveLength(2); // the third did not reach the portal
  });
});

describe("AbortSignal on the account operations", () => {
  const opened: any[] = [];
  afterEach(() => { for (const a of opened.splice(0)) a.close?.(); });

  async function accountApi(net: FakeNetwork) {
    const { S5APIWithIdentity } = await import("../../src/identity/api.js");
    const { MemoryLevelStore } = await import("../../src/kv/memory_level.js");
    const { testIdentity } = await import("./helpers/portal-harness.js");
    const api = new S5APIWithIdentity(net.node(), await testIdentity(), await MemoryLevelStore.open(), {
      portalRetry: FAST_RETRY,
      blobMissCache: { unavailableTtlMs: 30, notFoundTtlMs: 30 },
      storageServices: { reloadBaseDelayMs: 40, reloadMaxDelayMs: 120, absenceConfirmDelayMs: 5 },
      httpClient: { fetch: net.fetch, FormData: globalThis.FormData },
    } as any);
    opened.push(api);
    return api;
  }

  test("TK16 a register aborted after the portal received it is completed by login on retry — no second account", async () => {
    const net = new FakeNetwork(uniqueHost());
    const api = await accountApi(net);
    await api.initStorageServices();
    net.hangRegisterResponse = true; // the portal registers, then the response never comes
    const ac = new AbortController();
    const p = (api.registerAccount as any)(`https://${net.host}`, undefined, { signal: ac.signal });
    for (let i = 0; i < 50 && net.registrations === 0; i++) await sleep(10);
    ac.abort();
    const err = await rejection(p);
    expect(isS5AbortError(err)).toBe(true);
    expect(err.outcome).toBe("unknown");

    await sleep(FAST_RETRY.minCooldownMs + 50);
    await api.registerAccount(`https://${net.host}`);
    expect(net.registrations).toBe(1);
  });

  test("K17 one caller aborting its reload does not cancel another caller sharing the same read", async () => {
    const net = new FakeNetwork(uniqueHost());
    const api = await accountApi(net);
    net.slowRegistryMs = 80;
    const ac = new AbortController();
    const mine = (api.reloadStorageServices as any)({ signal: ac.signal });
    const theirs = api.reloadStorageServices();
    await sleep(10);
    ac.abort();
    expect(isS5AbortError(await rejection(mine))).toBe(true);
    expect((await theirs).state).toBe("absent");
  });
});
