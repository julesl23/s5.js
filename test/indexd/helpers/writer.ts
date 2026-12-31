/**
 * A device that changes "folders" at the registry layer, without FS5: a folder is a JSON blob with
 * its files, `{ name: hash }`. For the tests of D7 that must not depend on D5.
 */
import { serializeRegistryEntry, createRegistryEntry } from "../../../src/registry/entry.js";
import { blobOf, hex, signedEntry, unhex, type SignedEntry } from "../../../src/indexd/records.js";
import { headOf, type KeyItem } from "../../../src/indexd/index-store.js";
import { relation, storeGroup, type Group, type GroupHooks } from "../../../src/indexd/registry.js";
import { device, hashOf, text, type Device, type World } from "./core.js";
import { fastCrypto } from "./fast-crypto.js";

export type Folder = Record<string, string>;
export const pairOf = (key: number) => fastCrypto.newKeyPairEd25519(new Uint8Array(32).fill(key));
export const pkOf = async (key: number) => hex((await pairOf(key)).publicKey);

export interface Prepared { group: Group; folders: Map<number, { base?: SignedEntry; folder: Folder; entry: SignedEntry }> }

export class Writer {
  /** Entries this device has stored, by key. */
  readonly own = new Map<string, SignedEntry[]>();
  readonly superseded: Array<{ mine: string; head: string }> = [];
  private readonly told = new Set<string>();
  private constructor(readonly w: World, readonly d: Device) {}
  static async open(w: World, name: string, opts: Parameters<typeof device>[2] = {}) { return new Writer(w, await device(w, name, opts)); }

  async head(key: number): Promise<SignedEntry | undefined> { return headOf(await this.d.state.get<KeyItem>("key", await pkOf(key)), this.d.crypto)?.signed; }
  async folder(entry: SignedEntry | undefined): Promise<Folder> {
    return entry ? JSON.parse(new TextDecoder().decode(await this.d.blobs.read(blobOf(entry.entry)))) : {};
  }
  /** Changes built on what this device sees now; nothing is sent yet. `count` changes run the revision ahead. */
  async prepare(changes: Array<{ key: number; add?: Record<string, string>; remove?: string[]; count?: number; depth?: number; base?: SignedEntry; isNew?: boolean }>): Promise<Prepared> {
    const folders: Prepared["folders"] = new Map();
    const group: Group = { entries: [], blobs: [] };
    for (const c of changes) {
      const base = c.base ?? (await this.head(c.key));
      const folder = { ...(await this.folder(base)) };
      for (const n of c.remove ?? []) delete folder[n];
      for (const [n, content] of Object.entries(c.add ?? {})) {
        const data = text(content);
        folder[n] = await this.d.blobs.keep(data);
        group.blobs.push({ hash: folder[n], size: data.length, bytes: async () => data });
      }
      const listing = text(JSON.stringify(folder));
      const hash = await this.d.blobs.keep(listing);
      group.blobs.push({ hash, size: listing.length, bytes: async () => listing });
      const entry = signedEntry(serializeRegistryEntry(await createRegistryEntry(await pairOf(c.key), new Uint8Array([0x1e, ...unhex(hash)]), (base?.entry.revision ?? 0) + (c.count ?? 1), fastCrypto)), this.d.crypto);
      group.entries.push({ entry, base, removes: !!c.remove?.length, depth: c.depth ?? 0 });
      folders.set(c.key, { base, folder, entry });
    }
    return { group, folders };
  }
  async store(p: Prepared, hooks: GroupHooks = {}): Promise<void> {
    try {
      const { stored } = await storeGroup(this.d.blobs, p.group, hooks);
      this.remember(stored);
    } catch (e: any) { this.remember(e?.stored ?? []); throw e; }
  }
  private remember(entries: SignedEntry[]): void {
    for (const e of entries) { const pk = hex(e.entry.pk); this.own.set(pk, [...(this.own.get(pk) ?? []), e]); }
  }
  /** Sync, and look for own entries that lost a clash (D7.5). */
  async sync(): Promise<void> {
    await this.d.sync.sync();
    for (const [pk, mine] of this.own) {
      const item = await this.d.state.get<KeyItem>("key", pk);
      for (const e of mine) if (!this.told.has(e.id) && relation(item, e) === "other") { this.told.add(e.id); this.superseded.push({ mine: e.id, head: headOf(item, this.d.crypto)!.signed.id }); }
    }
  }
  names = async (key: number): Promise<string[]> => Object.keys(await this.folder(await this.head(key))).sort();
}
export { hashOf };
