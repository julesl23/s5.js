/**
 * Is it still the same account? (D5.6, OD15, R6-4)
 *
 * If the user removes the app from the Sia account, everything in it is deleted for good; approving
 * again gives an empty account in which the same App Key works. A device that slept through that is
 * never refused. So it remembers ONE object, the root folder's record, and asks for exactly that one:
 * gone by ordinary cleanup leaves a delete line in the feed for ever, an emptied account has none.
 */
import type { CryptoImplementation } from "../api/crypto.js";
import { DELETE_EVENTS_STAY } from "./assumed.js";
import { sleep, type Env } from "./env.js";
import { S5IndexdAccountEmptiedError } from "./errors.js";
import { headOf, type KeyItem, type PreparedEvent } from "./index-store.js";
import type { LocalState, Tx } from "./local-store.js";
import type { BoundedPort } from "./sync.js";

interface Remembered { id: string; gone?: 1 }

export class AccountCheck {
  constructor(
    private readonly state: LocalState,
    private readonly port: BoundedPort,
    private readonly crypto: CryptoImplementation,
    private readonly env: Env,
    private readonly rootKey: string,
    private readonly settleMs: number,
    private readonly onEmptied: () => void
  ) {}

  /** The app has to decide first (D5.9). */
  async emptied(): Promise<boolean> { return (await this.state.get("meta", "emptied")) !== undefined; }

  /** Part of every sync: a read may take in the delete line before anybody asks (R6-4). */
  async noteEvents(tx: Tx, events: PreparedEvent[]): Promise<void> {
    const r = await tx.get<Remembered>("meta", "remembered");
    if (r && !r.gone && events.some((e) => e.deleted && e.id === r.id)) tx.put("meta", "remembered", { ...r, gone: 1 } satisfies Remembered);
  }

  /** Resolves if it is the same account, or if this device has never seen anything in it. Any failure of a request means: not known. */
  async check(): Promise<void> {
    if (await this.emptied()) throw new S5IndexdAccountEmptiedError();
    const remembered = await this.state.get<Remembered>("meta", "remembered");
    if (remembered && DELETE_EVENTS_STAY && !(await this.isKnownThere(remembered.id))) {
      await this.state.transact(async (tx) => tx.put("meta", "emptied", { at: this.env.now() }));
      this.onEmptied();
      throw new S5IndexdAccountEmptiedError();
    }
    await this.remember();
  }

  private async isKnownThere(id: string): Promise<boolean> {
    for (let look = 0; ; look++) {
      if (await this.port.exists(id)) return true;
      if ((await this.state.get<Remembered>("meta", "remembered"))?.gone) return true;
      if (await this.port.lists(id)) return true;
      if (look > 0) return false;
      await sleep(this.env, this.settleMs);
    }
  }

  /** From now on the root folder's newest record. Only after a check has passed. */
  async remember(): Promise<void> {
    await this.state.transact(async (tx) => {
      const id = headOf(await tx.get<KeyItem>("key", this.rootKey), this.crypto)?.record?.o;
      const now = await tx.get<Remembered>("meta", "remembered");
      if (id && id !== now?.id) tx.put("meta", "remembered", { id } satisfies Remembered);
    });
  }
}
