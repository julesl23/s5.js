import { describe, expect, test, vi } from "vitest";
import { JSCryptoImplementation } from "../../src/api/crypto/js.js";
import { connectWith, generateAppId, S5Indexd } from "../../src/indexd/connect.js";
import { isS5IndexdApprovalError, isS5IndexdAppLimitError, isS5IndexdEnvironmentError } from "../../src/indexd/errors.js";
import { memoryStorage, MemoryStore } from "../../src/indexd/local-store.js";
import { recoveryPhrase } from "../../src/indexd/phrase.js";
import { S5UserIdentity } from "../../src/identity/identity.js";
import { generatePhrase } from "../../src/identity/seed_phrase/seed_phrase.js";
import { fastCrypto } from "./helpers/fast-crypto.js";
import { failure } from "./helpers/core.js";
import { APP, MINUTE, SEED, World } from "./helpers/person.js";

describe("connecting (D10)", () => {
  // T2.3
  test("the first time: a link, and the storage once the user has approved", async () => {
    const w = new World();
    const d = w.device("laptop");
    d.answer = "wait";
    const r = await d.connect();
    if (r.status !== "approval-required") throw new Error("no approval asked for");
    expect(r.approvalUrl).toMatch(/^https:\/\//);
    expect(r.expiresAt.getTime()).toBe(w.clock.time + 10 * MINUTE);
    const done = r.approved();
    await w.pass(MINUTE);
    d.answer = "approve";
    const s5 = await w.run(done);
    await w.run(s5.fs.put("home/a.txt", "a"));
    expect(await w.run(s5.fs.get("home/a.txt"))).toBe("a");
  });

  test("refused, expired, given up: typed, and the next attempt works", async () => {
    const w = new World();
    const d = w.device("laptop");
    const wait = async (act: (stop: AbortController) => Promise<void> | void) => {
      const r = await d.connect();
      if (r.status !== "approval-required") throw new Error("no approval asked for");
      const stop = new AbortController();
      const e = failure(r.approved({ signal: stop.signal }));
      await act(stop);
      return w.run(e);
    };
    d.answer = "reject";
    expect(await wait(() => {})).toMatchObject({ code: "S5_INDEXD_APPROVAL", reason: "rejected", retryable: false });
    d.answer = "wait";
    expect(await wait(() => w.pass(11 * MINUTE))).toMatchObject({ reason: "expired" });
    expect(await wait(async (stop) => { await w.pass(1000); stop.abort(); })).toMatchObject({ reason: "aborted" });
    d.answer = "approve";
    expect((await d.open()).s5).toBeInstanceOf(S5Indexd);
  });

  test("the user's plan allows no further app", async () => {
    const w = new World();
    w.user = w.indexer.user("anna", { maxApps: 0 });
    const r = await w.device("laptop").connect();
    if (r.status !== "approval-required") throw new Error();
    expect(isS5IndexdAppLimitError(await w.run(failure(r.approved())))).toBe(true);
  });

  // T2.4
  test("the next time: no approval, and nobody is waited for", async () => {
    const w = new World();
    const d = w.device("laptop");
    const t = await d.open();
    await t.put("home/a.txt", "a");
    await t.close();
    const asked = vi.fn();
    const c = d.connector();
    d.connector = () => ({ ...c, requestApproval: (s) => { asked(); return c.requestApproval(s); } });
    d.online = false;
    const at = w.clock.time;
    const r = await d.connect();
    expect(r.status).toBe("connected");
    expect(w.clock.time).toBe(at);
    expect(asked).not.toHaveBeenCalled();
    if (r.status === "connected") expect(await w.run(r.s5.fs.get("home/a.txt"))).toBe("a");
  });

  test("interrupted during the first look at the account: goes on without a new approval", async () => {
    const w = new World();
    const d = w.device("laptop");
    const r = await d.connect();
    if (r.status !== "approval-required") throw new Error();
    w.indexer.hook = ({ op }) => { if (op === "list") throw new Error("http error"); };
    expect((await w.run(failure(r.approved()))).code).toBe("S5_INDEXER_UNAVAILABLE");
    await w.run((async () => undefined)());
    w.indexer.hook = undefined;
    expect((await d.connect()).status).toBe("connected");
  });

  // T2.5
  test("the App Key is stored encrypted, and another seed cannot use it", async () => {
    const w = new World();
    const store = new MemoryStore();
    const d = w.device("laptop");
    d.storage = { kind: "memory", open: async () => store };
    d.crypto = new JSCryptoImplementation(); // the fast one of the tests hides nothing
    await d.open();
    const key = [...w.indexer.accounts.keys()][0];
    const raw = Buffer.concat([...store.items].flatMap(([k, v]) => [Buffer.from(k), Buffer.from(v.value)]));
    expect(raw.length).toBeGreaterThan(500);
    expect(raw.includes(Buffer.from(key, "hex"))).toBe(false);
    expect(raw.includes(Buffer.from(key))).toBe(false);
    expect(raw.includes("home")).toBe(false);
    d.seedPhrase = generatePhrase(fastCrypto);
    expect((await d.connect()).status).toBe("approval-required"); // it finds nothing of the other user
  });

  // T2.6
  test("neither phrase, App Key nor seed is ever printed or put into an error", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map((x) => { try { return typeof x === "string" ? x : JSON.stringify(x, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)); } catch { return String(x); } }).join(" "))));
    try {
      const w = new World();
      const d = w.device("laptop");
      const t = await d.open();
      await t.put("home/notes/a.txt", "a");
      await t.flush();
      d.online = false;
      lines.push(String((await w.run(failure(t.s5.flush()))) ?? ""), JSON.stringify(t.s5.status()), JSON.stringify(t.events));
      const phrase = recoveryPhrase((await S5UserIdentity.fromSeedPhrase(SEED, fastCrypto)).portalAccountSeed, fastCrypto);
      const all = lines.join("\n");
      for (const secret of [phrase, phrase.split(" ").slice(0, 3).join(" "), SEED, [...w.indexer.accounts.keys()][0]]) expect(all.includes(secret)).toBe(false);
    } finally { for (const s of spies) s.mockRestore(); }
  });

  test("wrong options are refused at once", async () => {
    const go = (o: object) => failure(connectWith({ seedPhrase: SEED, app: APP, storage: memoryStorage(), ...o } as any, { crypto: fastCrypto }));
    expect((await go({ app: { ...APP, id: "my-app" } })).message).toContain("generateAppId()");
    expect((await go({ app: { ...APP, id: "0".repeat(64) } })).message).toContain("random");
    expect((await go({ app: { ...APP, serviceUrl: "" } })).message).toContain("serviceUrl");
    expect(await go({ maxWaitingBytes: 0 })).toBeInstanceOf(RangeError);
    expect(generateAppId()).toMatch(/^[0-9a-f]{64}$/);
    expect(generateAppId()).not.toBe(generateAppId());
    // T5.26: in Node there is no place unless the app names one.
    vi.stubGlobal("indexedDB", undefined);
    const e = await failure(S5Indexd.connect({ seedPhrase: SEED, app: APP }));
    vi.unstubAllGlobals();
    expect(isS5IndexdEnvironmentError(e) && e.reason).toBe("no-local-storage");
  });

  test("the SDK does not take our phrase", async () => {
    const w = new World();
    const d = w.device("laptop");
    const c = d.connector();
    d.connector = () => ({ ...c, checkPhrase: () => { throw new Error("bad word"); } });
    const e = await w.run(failure(d.connect()));
    expect(isS5IndexdApprovalError(e) && e.reason).toBe("key-mismatch");
  });
});
