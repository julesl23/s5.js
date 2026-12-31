/**
 * One holder at a time for uploads and cleanup, across the tabs of a device (D7.6): Web Locks in a
 * browser. In Node a storage folder belongs to one process (see `local-store-node.ts`), so a lock
 * inside the process is enough.
 */
export interface Locks {
  /** The lock if it is free now; call the result to give it back. */
  tryLock(name: string): Promise<(() => void) | undefined>;
}

/** Locks within one process (or one test). */
export class ProcessLocks implements Locks {
  private readonly held = new Set<string>();
  async tryLock(name: string): Promise<(() => void) | undefined> {
    if (this.held.has(name)) return undefined;
    this.held.add(name);
    let open = true;
    return () => { if (open) { open = false; this.held.delete(name); } };
  }
}

const inProcess = new ProcessLocks();

export function systemLocks(): Locks {
  const web = (globalThis as any).navigator?.locks;
  if (typeof web?.request !== "function") return inProcess;
  return {
    tryLock: (name) =>
      new Promise((resolve, reject) => {
        web.request(name, { ifAvailable: true }, (lock: unknown) => {
          if (!lock) return resolve(undefined);
          // The browser keeps the lock until this promise settles, or the tab is gone.
          return new Promise<void>((release) => resolve(() => release()));
        }).catch(reject);
      }),
  };
}
