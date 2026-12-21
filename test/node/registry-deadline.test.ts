/**
 * The registry's first-access P2P wait ends by the clock (beta.57, R2/F13).
 *
 * It counted 500 iterations of `delay(5)` and never looked at the clock. In a background browser
 * tab timers are clamped to ~1 s, so the "2.5 s" wait became ~500 s — on the init path.
 */
import { describe, expect, test } from "vitest";
import { S5RegistryService } from "../../src/node/registry.js";
import { MemoryLevelStore } from "../../src/kv/memory_level.js";
import { makeP2PStub } from "../fs/helpers/registry-tabs.js";

describe("registry first-access wait (T4.4)", () => {
  test("ends at its time budget even when each timer tick is slow (a throttled background tab)", async () => {
    const reg = new S5RegistryService(makeP2PStub(1) as any, await MemoryLevelStore.open());
    (reg as any).delay = (ms: number) => new Promise((r) => setTimeout(r, Math.max(ms, 50))); // coarse timers
    const started = Date.now();
    expect(await reg.get(new Uint8Array(33).fill(1))).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(4000);
  }, 8000);
});
