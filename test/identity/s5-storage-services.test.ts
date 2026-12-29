/**
 * The account-record state through the public `S5` object (beta.57, D2a, K3, K8, K17).
 *
 * `S5.create` needs real peers, so `S5` is built through its private constructor (the
 * fs-instance-memoization pattern) over the fake network's node.
 */
import { afterEach, describe, expect, test } from "vitest";
import { S5 } from "../../src/s5.js";
import { MemoryLevelStore } from "../../src/kv/memory_level.js";
import { generatePhrase } from "../../src/identity/seed_phrase/seed_phrase.js";
import { isS5StorageServicesUnavailableError } from "../../src/identity/errors.js";
import { FakeNetwork } from "./helpers/fake-portal.js";
import { crypto, rejection, uniqueHost } from "./helpers/portal-harness.js";

const opened: any[] = [];
afterEach(() => { for (const s of opened.splice(0)) s.close?.(); });

async function s5Over(net: FakeNetwork, opts: Record<string, unknown> = {}) {
  const node: any = net.node();
  node.p2p = {
    peers: new Map(), getConnectionStatus: () => "connected", onConnectionChange: () => () => {},
    close() { for (const p of this.peers.values()) p.socket.close(); },
  };
  const authStore = await MemoryLevelStore.open();
  const s5 = new (S5 as any)({
    node,
    authStore,
    identity: undefined,
    storageServices: { reloadBaseDelayMs: 40, reloadMaxDelayMs: 120, absenceConfirmDelayMs: 5, ...(opts.storageServices as object) },
    portalHints: opts.portalHints,
    blobMissCache: { unavailableTtlMs: 30, notFoundTtlMs: 30 },
    httpClient: { fetch: net.fetch, FormData: globalThis.FormData },
  });
  opened.push(s5);
  return { s5, authStore };
}

describe("S5 public surface for the account record", () => {
  test("T2.7 recover against an unreadable record succeeds degraded; status, event and reload are on S5", async () => {
    const net = new FakeNetwork(uniqueHost());
    const phrase = generatePhrase(crypto);
    const { s5: first } = await s5Over(net);
    await first.recoverIdentityFromSeedPhrase(phrase);
    await first.registerOnNewPortal(`https://${net.host}`);
    net.markAllBlobsUnavailable();

    const { s5, authStore } = await s5Over(net);
    const events: string[] = [];
    s5.onStorageServicesStatusChange((st: any) => events.push(st.state));
    await s5.recoverIdentityFromSeedPhrase(phrase); // resolves: degraded, not failed
    expect(s5.storageServicesStatus.state).toBe("unavailable");
    expect(await authStore.contains(new TextEncoder().encode("identity_main"))).toBe(true); // completed ⇒ stored
    expect(isS5StorageServicesUnavailableError(await rejection(s5.registerOnNewPortal(`https://${net.host}`)))).toBe(true);
    expect(net.registrations).toBe(1);

    net.restoreBlobs();
    await new Promise((r) => setTimeout(r, 60));
    expect((await s5.reloadStorageServices()).state).toBe("loaded");
    expect(events).toEqual(["unavailable", "loaded"]);
  });

  test("TK17 a recover that does not complete stores no identity (strict start-up rejects)", async () => {
    const net = new FakeNetwork(uniqueHost());
    const phrase = generatePhrase(crypto);
    const { s5: first } = await s5Over(net);
    await first.recoverIdentityFromSeedPhrase(phrase);
    await first.registerOnNewPortal(`https://${net.host}`);
    net.markAllBlobsUnavailable();

    const { s5, authStore } = await s5Over(net, { storageServices: { strict: true } });
    expect(isS5StorageServicesUnavailableError(await rejection(s5.recoverIdentityFromSeedPhrase(phrase)))).toBe(true);
    expect(await authStore.contains(new TextEncoder().encode("identity_main"))).toBe(false);
    expect(s5.hasIdentity).toBe(false);
  });

  test("TK8 S5.close() stops the reload loop and closes peer sockets; later account calls reject", async () => {
    const net = new FakeNetwork(uniqueHost());
    const phrase = generatePhrase(crypto);
    const { s5: first } = await s5Over(net);
    await first.recoverIdentityFromSeedPhrase(phrase);
    await first.registerOnNewPortal(`https://${net.host}`);
    net.markAllBlobsUnavailable();

    const { s5 } = await s5Over(net);
    let closedSockets = 0;
    (s5 as any).node.p2p.peers.set("wss://x", { socket: { close: () => { closedSockets++; } }, isConnected: true });
    await s5.recoverIdentityFromSeedPhrase(phrase);
    s5.close();
    expect(closedSockets).toBe(1);
    const reads = net.registryReads;
    await new Promise((r) => setTimeout(r, 300));
    expect(net.registryReads).toBe(reads);
    await rejection(s5.registerOnNewPortal(`https://${net.host}`));
  });
});

describe("status events across an identity switch (CR4)", () => {
  test("switching identities never reports 'closed' on a live instance, and forwards the new identity's state", async () => {
    const net = new FakeNetwork(uniqueHost());
    const [p1, p2] = [generatePhrase(crypto), generatePhrase(crypto)];
    const { s5: setup } = await s5Over(net);
    await setup.recoverIdentityFromSeedPhrase(p2);
    await setup.registerOnNewPortal(`https://${net.host}`); // identity 2 has a record…
    net.markAllBlobsUnavailable(); // …that is about to be unreadable

    const { s5 } = await s5Over(net);
    await s5.recoverIdentityFromSeedPhrase(p1); // identity 1: brand new, fine
    const events: string[] = [];
    s5.onStorageServicesStatusChange((st: any) => events.push(st.state));
    await s5.recoverIdentityFromSeedPhrase(p2); // switch: degraded
    expect(s5.storageServicesStatus.state).toBe("unavailable");
    expect(events).not.toContain("closed");
    expect(events).toContain("unavailable");
  });
});
