import { readBack } from "./dirv1/cbor-config.js";
import type { DirRef, DirV1, FileRef } from "./dirv1/types.js";
import { MAGIC_LARGE_FOLDER, MAGIC_SMALL_FOLDER } from "./dirv1/serialisation.js";
import { S5FolderFormatError, S5InvalidPathError } from "./errors.js";
import { HAMT, blobAddress } from "./hamt/hamt.js";
import { OldFolder, keepAsRecovered, readOldFolder } from "./hamt/old-form.js";
import type { TreeBlobs, TreeEntry } from "./hamt/types.js";
import { wellFormed, withWellFormedNames } from "./hamt/utils.js";
import { isStorable, storedForms } from "./names.js";

/** From this many entries on (files and folders together) a folder keeps them in a tree of blobs. */
const LARGE_FOLDER_AT = 1000;

/**
 * How that tree is built. A node with more than 100 entries in one of its 32 slots moves them into
 * a node of their own, so that a save sends a small part of a large folder and not all of it.
 */
const TREE_CONFIG = { bitsPerLevel: 5, maxInlineEntries: 100, hashFunction: 0 } as const;

/** Are the entries of this folder kept in a tree (in whatever form)? */
export function isLargeFolder(dir: DirV1): boolean {
  return !!dir.header?.sharding;
}

/**
 * The entries of ONE folder, however they are kept: up to 999 in the folder blob itself, from
 * 1,000 on in a tree (`hamt/hamt.ts`), or in the lossy tree of beta.57 and earlier
 * (`hamt/old-form.ts`). The only place that knows the difference.
 *
 * Keys are `f:<file name>` and `d:<folder name>`. Which stored entry a name stands for is decided
 * here and nowhere else (`candidates`, `keyOf`).
 *
 * To change a folder, open it, change it, and call `store()`: that stores the tree and makes `dir`
 * refer to it. Storing `dir` itself is up to the caller. An instance that is only read may be
 * shared; one that is changed must not be.
 */
export class FolderEntries {
  /** The folder blob is encrypted. The blobs of a tree are not, so its entries stay in the folder blob. */
  private encrypted = false;

  private constructor(
    private readonly dir: DirV1,
    private readonly blobs: TreeBlobs,
    private tree?: HAMT,
    private files = 0,
    /** beta.57 or earlier may have lost saves in this folder that it reported as done. */
    readonly savesMayBeLost = false,
    /** Set only while a part of a folder in the old form cannot be loaded. */
    private readonly incomplete?: OldFolder
  ) {}

  /**
   * @param restoreLink The address of a subfolder by its name. Give it when the folder is to be
   *   changed: beta.57 and earlier did not store these addresses, and they must not be stored
   *   without them again.
   */
  static async open(
    dir: DirV1,
    blobs: TreeBlobs,
    restoreLink?: (name: string) => Promise<Uint8Array>
  ): Promise<FolderEntries> {
    const entries = await FolderEntries.read(dir, blobs, restoreLink);
    entries.encrypted = blobs.encrypted === true;
    return entries;
  }

  private static async read(
    dir: DirV1,
    blobs: TreeBlobs,
    restoreLink?: (name: string) => Promise<Uint8Array>
  ): Promise<FolderEntries> {
    if (!isLargeFolder(dir)) return new FolderEntries(dir, blobs);
    const { type, root } = dir.header.sharding!;
    if (type !== "hamt" || !(root?.cid instanceof Uint8Array)) {
      throw new S5FolderFormatError("the way its entries are kept is unknown", blobs.path);
    }

    if (dir.magic === MAGIC_LARGE_FOLDER) {
      const tree = await HAMT.deserialise(await blobs.downloadBlobAsBytes(root.cid.slice()), blobs);
      if (tree.count !== root.totalEntries) {
        throw new S5FolderFormatError("the folder and the list of its entries contradict each other", blobs.path);
      }
      tree.deepest = Math.max(tree.deepest, root.depth);
      return new FolderEntries(dir, blobs, tree, root.fileCount, root.savesMayBeLost);
    }

    // The old form is read as a whole and held as a tree that is not stored yet: reading it and
    // converting it cannot disagree, and the first save stores that tree.
    const old = await readOldFolder(dir, blobs);
    if (old.problem) return new FolderEntries(dir, blobs, undefined, 0, old.savesMayBeLost, old);
    if (restoreLink) {
      for (const [key, value] of old.entries) {
        if (key.startsWith("d:") && isLinkLost(value as DirRef)) {
          (value as DirRef).link.publicKey = await restoreLink(key.slice(2));
        }
      }
    }
    const tree = await HAMT.fromEntries(blobs, old.entries, TREE_CONFIG);
    return new FolderEntries(dir, blobs, tree, countFiles(old.entries), old.savesMayBeLost);
  }

  /** Only `get` works, and only for names that can be found; everything else throws. */
  get isIncomplete(): boolean {
    return this.incomplete !== undefined;
  }

  /** Number of entries, files and folders together. */
  get count(): number {
    if (this.incomplete) throw this.incomplete.problem;
    return this.tree ? this.tree.count : this.dir.files.size + this.dir.dirs.size;
  }

  get fileCount(): number {
    return this.tree ? this.files : this.dir.files.size;
  }

  get directoryCount(): number {
    return this.count - this.fileCount;
  }

  async get(key: string): Promise<FileRef | DirRef | undefined> {
    if (this.incomplete) {
      let problem: unknown;
      for (const stored of this.candidates(key)) {
        try {
          return this.incomplete.find(stored);
        } catch (e) {
          problem ??= e;
        }
      }
      throw problem;
    }
    for (const stored of this.candidates(key)) {
      const value = await this.at(stored);
      if (value) return value;
    }
    return undefined;
  }

  /**
   * The key under which something is to be saved: that of the entry it replaces, or a new one.
   * Throws if the name is new and would change when it is stored.
   */
  async keyToSave(key: string): Promise<string> {
    if (this.incomplete) throw this.incomplete.problem;
    const known = await this.keyOf(key);
    if (known === undefined && !isStorable(key.slice(2))) throw new S5InvalidPathError(key.slice(2), "changes");
    return known ?? key;
  }

  /** The entries of a LARGE folder in the order of its tree; see `HAMT.entries`. */
  entries(afterKey?: string, ahead?: number): AsyncIterableIterator<TreeEntry> {
    if (this.incomplete) throw this.incomplete.problem;
    return this.tree!.entries(afterKey === undefined ? undefined : wellFormed(afterKey), ahead);
  }

  async set(key: string, value: FileRef | DirRef): Promise<void> {
    key = await this.keyToSave(key);
    if (!this.tree) this.inline(key).set(key.slice(2), value);
    else if ((await this.tree.insert(key, value)) && key.startsWith("f:")) this.files++;
  }

  async remove(key: string): Promise<void> {
    if (this.incomplete) throw this.incomplete.problem;
    const stored = await this.keyOf(key);
    if (stored === undefined) return;
    if (!this.tree) this.inline(stored).delete(stored.slice(2));
    else if ((await this.tree.delete(stored)) && stored.startsWith("f:")) this.files--;
  }

  /**
   * Bring `dir` up to date. A folder that has reached 1,000 entries moves them into a tree; a large
   * folder that has lost its last entry becomes an ordinary one again. An encrypted folder (the
   * root) never has a tree, and one that beta.57 gave it is taken back.
   */
  async store(): Promise<void> {
    const { dir } = this;
    if (this.encrypted) {
      if (!this.tree) return;
      const entries: TreeEntry[] = [];
      for await (const entry of this.tree.entries()) entries.push(entry);
      dir.magic = MAGIC_SMALL_FOLDER;
      delete dir.header.sharding;
      dir.files.clear();
      dir.dirs.clear();
      for (const [key, value] of entries) this.inline(key).set(key.slice(2), value);
      this.tree = undefined;
      return;
    }
    if (!this.tree) {
      if (this.count < LARGE_FOLDER_AT) return;
      // Names from the folder blob, as they were stored: two may become the same one.
      const entries = new Map<string, FileRef | DirRef>();
      const add = (key: string, ref: FileRef | DirRef) => {
        if (entries.has(key)) keepAsRecovered(entries, key, ref);
        else entries.set(key, ref);
      };
      for (const [name, ref] of withWellFormedNames(dir.files)) add(`f:${name}`, ref);
      for (const [name, ref] of withWellFormedNames(dir.dirs)) add(`d:${name}`, ref);
      this.files = countFiles([...entries]);
      this.tree = await HAMT.fromEntries(this.blobs, entries, TREE_CONFIG);
    }
    if (this.tree.count === 0) {
      dir.magic = MAGIC_SMALL_FOLDER;
      delete dir.header.sharding;
    } else {
      await this.tree.commit();
      const { hash } = await this.blobs.uploadBlob(new Blob([this.tree.serialise() as BlobPart]));
      dir.magic = MAGIC_LARGE_FOLDER;
      // The order of these keys is part of the stored form.
      dir.header.sharding = {
        type: "hamt",
        config: {
          bitsPerLevel: this.tree.config.bitsPerLevel,
          maxInlineEntries: this.tree.config.maxInlineEntries,
          hashFunction: this.tree.config.hashFunction,
        },
        root: {
          cid: blobAddress(hash),
          totalEntries: this.tree.count,
          depth: this.tree.deepest,
          fileCount: this.files,
          ...(this.savesMayBeLost ? { savesMayBeLost: true } : {}),
        },
      };
    }
    // Last, so that a failed upload leaves `dir` as it was. In the old form there may be entries here.
    dir.files.clear();
    dir.dirs.clear();
  }

  /**
   * The keys under which an entry may be kept that an app calls `key`, the exact one first. Of the
   * entries in a folder blob also the one that earlier releases showed under this name in `list()`.
   */
  private candidates(key: string): string[] {
    const [kind, name] = [key.slice(0, 2), key.slice(2)];
    const names = storedForms(name);
    if (!this.tree && !this.incomplete && !this.inline(key).has(name)) {
      for (const stored of this.inline(key).keys()) if (stored !== name && readBack(stored) === name) names.push(stored);
    }
    return names.map((n) => kind + n);
  }

  /**
   * For changes: the key of the entry that `key` certainly stands for, `undefined` if there is none.
   * Throws if there is a file that only may be the one that is meant: replacing or deleting it could
   * lose somebody else's file.
   */
  private async keyOf(key: string): Promise<string | undefined> {
    const there: string[] = [];
    for (const stored of this.candidates(key)) {
      if (!(await this.at(stored))) continue;
      if (stored === key) return key;
      there.push(stored);
    }
    // Folders whose names look alike have the same address, so they are the same folder.
    if (there.length === 0 || key.startsWith("d:")) return there[0];
    if (there.length === 1 && isStorable(key.slice(2))) return there[0];
    throw new S5InvalidPathError(key.slice(2), "looks-alike");
  }

  private async at(key: string): Promise<FileRef | DirRef | undefined> {
    return this.tree ? this.tree.get(key) : this.inline(key).get(key.slice(2));
  }

  private inline(key: string): Map<string, FileRef | DirRef> {
    return key.startsWith("f:") ? this.dir.files : this.dir.dirs;
  }
}

/** Did beta.57 or earlier drop the address of this subfolder? */
export function isLinkLost(ref: DirRef): boolean {
  return ref.link.type === "mutable_registry_ed25519" && !ref.link.publicKey;
}

function countFiles(entries: TreeEntry[]): number {
  return entries.filter(([key]) => key.startsWith("f:")).length;
}
