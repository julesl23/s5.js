/** A user with devices, on a fake indexer: the whole module, FS5 included. */
import { behindWorker } from "./remote.js";
import { vi } from "vitest";
import type { CryptoImplementation } from "../../../src/api/crypto.js";
import type { FS5 } from "../../../src/fs/fs5.js";
import { connectWith, type ConnectOptions, type S5Indexd } from "../../../src/indexd/connect.js";
import { memoryStorage, type LocalStorage } from "../../../src/indexd/local-store.js";
import type { SiaConnector } from "../../../src/indexd/port.js";
import type { IndexdEvent } from "../../../src/indexd/status.js";
import { fastCrypto } from "./fast-crypto.js";
import { FakeIndexer, type FakeUser } from "./fake-indexer.js";
import { TestSurroundings, VirtualClock } from "./virtual-clock.js";
import { generatePhrase } from "../../../src/identity/seed_phrase/seed_phrase.js";

// Time is simulated here, so a limit in real time says nothing. It only ends a test that hangs.
vi.setConfig({ testTimeout: 60_000 });

export const APP = { id: "0123456789abcdef".repeat(4), name: "Notes", description: "Test", serviceUrl: "https://notes.example" };
/** Always the same phrase: signatures decide ties, so another one can lead to another course of events. */
export const phraseNo = (n: number): string => { let i = n; return generatePhrase({ ...fastCrypto, hashBlake3Sync: fastCrypto.hashBlake3Sync.bind(fastCrypto), generateSecureRandomBytes: (len: number) => Uint8Array.from({ length: len }, () => (i = (i * 48271 + 11) % 2147483647) & 255) } as typeof fastCrypto); };
export const SEED = phraseNo(Number(process.env.PHRASE ?? 1));
export const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

export class World {
  readonly clock = new VirtualClock().install();
  readonly indexer = new FakeIndexer(this.clock);
  user: FakeUser = this.indexer.user("anna");
  run<T>(p: Promise<T>): Promise<T> { return this.clock.run(p); }
  pass(ms: number): Promise<void> { return this.clock.advance(ms); }
  device(name: string, options: Partial<ConnectOptions> = {}): Device { return new Device(this, name, options); }
  /** Texts of the registry layer and of files that are in the account now. */
  get account(): ReturnType<FakeIndexer["only"]> { return this.indexer.only(); }
}

export class Tab {
  readonly events: IndexdEvent[] = [];
  constructor(readonly device: Device, readonly s5: S5Indexd, readonly env: { stop(): void }) { s5.on("status", (e) => void this.events.push(e)); }
  get fs(): FS5 { return this.s5.fs; }
  put(path: string, text: string, opts?: any): Promise<void> { return this.device.w.run(this.fs.put(path, text, opts)); }
  get(path: string): Promise<any> { return this.device.w.run(this.fs.get(path)); }
  delete(path: string): Promise<boolean> { return this.device.w.run(this.fs.delete(path)); }
  flush(): Promise<void> { return this.device.w.run(this.s5.flush()); }
  async list(path: string): Promise<string[]> {
    return this.device.w.run((async () => { const out: string[] = []; for await (const e of this.fs.list(path)) out.push(e.name); return out.sort(); })());
  }
  /** The whole tree: path to text; an empty folder is `null`. */
  tree(path = "home"): Promise<Record<string, string | null>> { return this.device.w.run(this.walk(path)); }
  private async walk(path: string): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    let any = false;
    for await (const e of this.fs.list(path)) {
      any = true;
      const at = `${path}/${e.name}`;
      if (e.type === "directory") Object.assign(out, await this.walk(at)); else out[at] = String(await this.fs.get(at));
    }
    if (!any && path !== "home") out[path] = null;
    return out;
  }
  of<T extends IndexdEvent["type"]>(type: T): Array<Extract<IndexdEvent, { type: T }>> { return this.events.filter((e) => e.type === type) as any; }
  /** Gone without a word: nothing of this tab runs any more. */
  private end!: () => void;
  /** Resolves when it has crashed: nothing it was asked for will ever be answered. */
  readonly gone = new Promise<void>((r) => { this.end = r; });
  crash(): void { this.end(); this.env.stop(); (this.s5 as any).inside.state.stop(() => new Error("this tab has crashed")); (this.s5 as any).inside.uploader.close(); this.device.surroundings.releaseLocks(); }
  close(): Promise<number> { return this.device.w.run(this.s5.close()); }
}

export class Device {
  readonly surroundings: TestSurroundings;
  storage: LocalStorage = memoryStorage();
  answer: "approve" | "reject" | "wait" = "approve";
  seedPhrase = SEED;
  crypto: CryptoImplementation = fastCrypto;
  user?: FakeUser;
  constructor(readonly w: World, readonly name: string, readonly options: Partial<ConnectOptions>) { this.surroundings = new TestSurroundings(w.clock); }
  connector(actor = this.name): SiaConnector { return this.w.indexer.connector({ actor, appId: APP.id, user: () => this.user ?? this.w.user, surroundings: this.surroundings, answer: () => this.answer }); }
  connect(more: Partial<ConnectOptions> = {}, env = this.surroundings.env()) {
    return this.w.run(connectWith({ seedPhrase: this.seedPhrase, app: APP, storage: this.storage, ...this.options, ...more }, { env, crypto: this.crypto, connector: async () => (process.env.S5_INDEXD_REMOTE === "1" ? behindWorker(this.connector()) : this.connector()) }));
  }
  /** Open the app; approve if asked. */
  async open(more: Partial<ConnectOptions> = {}): Promise<Tab> {
    const env = this.surroundings.env();
    const r = await this.connect(more, env);
    const s5 = r.status === "connected" ? r.s5 : await this.w.run(r.approved());
    return new Tab(this, s5, env);
  }
  set online(on: boolean) { this.surroundings.setOnline(on); }
}
