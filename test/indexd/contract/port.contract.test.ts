import { describe, expect, test } from "vitest";
import { bytesToHex } from "@noble/hashes/utils";
import { DEFAULT_PROFILE, SMALL_PROFILE } from "../../../src/indexd/assumed.js";
import { isPortError } from "../../../src/indexd/errors.js";
import { FakeIndexer, MiB } from "../helpers/fake-indexer.js";
import { TestSurroundings, VirtualClock } from "../helpers/virtual-clock.js";
import { all, portContract } from "./port-contract.js";

const fake = () => { const clock = new VirtualClock(); return { clock, indexer: new FakeIndexer(clock) }; };
portContract("the fake", async () => {
  const { clock, indexer } = fake();
  return { a: indexer.open("a"), b: indexer.open("b"), wait: (ms) => clock.advance(ms), run: (p) => clock.run(p) };
});

// T7.1, opt-in:  S5_INDEXD_LIVE=1 npx vitest run test/indexd/contract
// Needs prototypes/indexd-phase0/.env.local (made by its `connect` script), and writes to that account.
if (process.env.S5_INDEXD_LIVE === "1") {
  portContract("sia.storage", async () => {
    const { readFileSync } = await import("node:fs");
    const { hexToBytes } = await import("@noble/hashes/utils");
    const { siaConnector } = await import("../../../src/indexd/sia-adapter.js");
    const env = Object.fromEntries(readFileSync(new URL("../../../prototypes/indexd-phase0/.env.local", import.meta.url), "utf8").split("\n").map((l) => l.split(/=(.*)/s) as [string, string]));
    const connector = await siaConnector(env.INDEXER, { id: env.APP_ID_A, name: "S5.js Phase 0", description: "Throwaway test app for S5.js. Safe to remove.", serviceUrl: "https://example.com" });
    const port = async () => (await connector.connect(hexToBytes(env.APP_KEY_A))) ?? Promise.reject(new Error("the App Key is refused"));
    return { a: await port(), b: await port(), wait: (ms) => new Promise((r) => setTimeout(r, ms)), run: (p) => p };
  });
}

/** What cannot be asked of a live service on demand. Q6 checks these by hand. */
describe("the fake, where the contract cannot look", () => {
  const item = (n = 10, m = "m") => ({ data: new Uint8Array(n).fill(3), metadata: new TextEncoder().encode(m) });
  const fail = (p: Promise<unknown>) => p.then(() => undefined, (e) => e);

  test("storage full: at the app's limit and at the plan's, told apart; the rest of the account is untouched (N7)", async () => {
    const { clock, indexer } = fake();
    const app = indexer.open("a", indexer.user("x", { appMaxBytes: 20 * MiB }));
    await clock.run(app.send([item()], SMALL_PROFILE));
    expect(isPortError(await clock.run(fail(app.send([item()], SMALL_PROFILE))), "app-full")).toBe(true);
    const plan = indexer.open("a", indexer.user("y", { maxBytes: 20 * MiB }), "bb".repeat(32));
    expect(isPortError(await clock.run(fail(plan.send([item()], DEFAULT_PROFILE))), "account-full")).toBe(true);
    expect((await clock.run(plan.account())).usedBytes).toBe(0);
  });

  test("while its line waits for a new place, a live object is missing from the listing (N5)", async () => {
    const { clock, indexer } = fake();
    const port = indexer.open();
    const [o] = await clock.run(port.send([item()], SMALL_PROFILE));
    await clock.run(port.pin(o));
    expect(await clock.run(all(port))).toEqual([]);
    await clock.advance(1000);
    expect(await clock.run(all(port))).toHaveLength(1);
    indexer.repair("aa".repeat(32));
    expect(await clock.run(all(port))).toEqual([]);
    expect(await clock.run(port.exists(o.id))).toBe(true);
    await clock.advance(1000);
    expect(await clock.run(all(port))).toHaveLength(1);
  });

  test("legal hold: neither deleted nor 'gone' (N3)", async () => {
    const { clock, indexer } = fake();
    const port = indexer.open();
    const [o] = await clock.run(port.send([item()], SMALL_PROFILE));
    await clock.run(port.pin(o));
    indexer.held.add(o.id);
    expect(isPortError(await clock.run(fail(port.remove(o.id))), "held")).toBe(true);
    expect(await clock.run(port.exists(o.id))).toBe(true);
  });

  test("approval withdrawn: refused at once, deleted later; registering in between is refused too (sia.storage, 2026-12-31)", async () => {
    const { clock, indexer } = fake();
    const user = indexer.user("u");
    const c = indexer.connector({ actor: "phone", appId: "app1", user: () => user });
    const phrase = "a b c d e f g h i j k l";
    const register = async () => (await (await c.requestApproval()).approved()).register(phrase);
    const { port, appKey } = await clock.run(register());
    const [o] = await clock.run(port.send([item()], SMALL_PROFILE));
    await clock.run(port.pin(o));
    await clock.advance(2000);
    indexer.withdraw(user, "app1");
    expect(isPortError(await clock.run(fail(port.account())), "withdrawn")).toBe(true);
    expect(await clock.run(c.connect(appKey))).toBeUndefined();
    expect(isPortError(await clock.run(fail(register())), "withdrawn")).toBe(true);
    await clock.advance(10 * 60_000);
    const later = await clock.run(register());
    expect(bytesToHex(later.appKey)).toBe(bytesToHex(appKey));
    expect(await clock.run(all(later.port))).toEqual([]); // no delete line of the old account either
    expect((await clock.run(later.port.account())).usedBytes).toBe(0);
    // The key works again on a device that was never refused, and pinning an old object succeeds (R6-12).
    await clock.run(port.pin(o));
    expect(await clock.run(later.port.exists(o.id))).toBe(true);
  });

  test("app limit, refusal, expiry, wrong clocks, no connection", async () => {
    const { clock, indexer } = fake();
    const user = indexer.user("u", { maxApps: 1 });
    const surroundings = new TestSurroundings(clock);
    let answer: "approve" | "reject" | "wait" = "approve";
    const connector = (appId: string) => indexer.connector({ actor: "x", appId, user: () => user, surroundings, answer: () => answer });
    const register = async (id: string) => (await (await connector(id).requestApproval()).approved()).register("a b c d e f g h i j k l");
    const { port } = await clock.run(register("one"));
    expect(isPortError(await clock.run(fail(register("two"))), "app-limit")).toBe(true);
    await clock.run(register("one")); // the same app again uses no slot
    answer = "reject";
    expect(isPortError(await clock.run(fail(register("one"))), "rejected")).toBe(true);
    answer = "wait";
    expect(isPortError(await clock.run(fail(register("one"))), "expired")).toBe(true);
    surroundings.clockSkew = -5 * 60_000;
    expect(isPortError(await clock.run(fail(port.account())), "clock")).toBe(true);
    surroundings.clockSkew = 10 * 60_000;
    expect(await clock.run(fail(port.send([item()], SMALL_PROFILE)))).toBeDefined();
    expect(isPortError(await clock.run(fail(port.remove("00".repeat(32)))), "gone")).toBe(true); // a clock that is ahead can still delete
    surroundings.clockSkew = 0;
    surroundings.isOnline = false;
    expect(isPortError(await clock.run(fail(port.account())), "unavailable")).toBe(true);
  });
});
