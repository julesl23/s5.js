/**
 * After the account was emptied (D5.9): what this device still has, and what the app decides about it.
 */
import type { DirV1 } from "../fs/dirv1/types.js";
import { Blobs, isConstant, type FileItem } from "./blobs.js";
import { childKey, joined, type Folders, type FolderState } from "./folders.js";
import { entriesOf, MissingPart, type EntryKey, type Ref } from "./listing.js";
import type { Tx } from "./local-store.js";
import { hex } from "./records.js";

interface Found { path: string; pk: string; revision: number; entries: Array<[EntryKey, Ref]> }
export interface Survey {
  folders: Found[];
  /** Files whose content is on this device, and paths of those (and of folders) that are not. */
  here: number;
  gone: string[];
}

/** Everything this device shows, as far as it is really here. Asks nobody. */
export function survey(folders: Folders): Promise<Survey> { return folders.state.transact((tx) => surveyIn(tx, folders)); }

async function surveyIn(tx: Tx, folders: Folders): Promise<Survey> {
  const out: Survey = { folders: [], here: 0, gone: [] };
  const walk = async (path: string): Promise<boolean> => {
    const pk = hex((await folders.keys(path)).publicKey);
    const { entry } = await folders.view(tx, pk);
    if (!entry) return false;
    const found: Found = { path, pk, revision: entry.entry.revision, entries: [] };
    let dir: DirV1 | undefined;
    const all: Array<[EntryKey, Ref]> = [];
    try {
      dir = await folders.listing(tx, entry, path);
      for await (const e of entriesOf(dir!, folders.parts(tx))) all.push(e);
    } catch (e) {
      if (e instanceof MissingPart) return false;
      throw e;
    }
    out.folders.push(found);
    for (const [key, ref] of all) {
      const at = joined(path, key.slice(2));
      if ("link" in ref) {
        // A folder linked from elsewhere has a key of its own, which this device does not have.
        const own = childKey(ref) === hex((await folders.keys(at)).publicKey);
        if (own && (await walk(at))) found.entries.push([key, ref]); else out.gone.push(at);
      } else if (await Blobs.has(tx, hex(ref.hash))) { found.entries.push([key, ref]); out.here++; }
      else out.gone.push(at);
    }
    return true;
  };
  await walk("");
  return out;
}

/** Everything known about the account is forgotten. */
async function forgetAccount(tx: Tx, names: Record<"obj" | "blob" | "key" | "folder" | "marks" | "pin", string[]>): Promise<void> {
  for (const [kind, list] of Object.entries(names)) for (const n of list) tx.delete(kind, n);
  for (const n of ["cursor", "newer", "remembered", "emptied", "blocked", "full", "freeing", "clock"]) tx.delete("meta", n);
}
async function known(folders: Folders) {
  const of = async (kind: string) => (await folders.state.all(kind)).map(([n]) => n);
  return { obj: await of("obj"), blob: await of("blob"), key: await of("key"), folder: await of("folder"), marks: await of("marks"), pin: await of("pin") };
}

/**
 * `upload`: everything that is really on this device waits for upload again, on a base that is not
 * checked: if another device was first, the contents are put together (D5.10). Answers the paths of
 * what is not here and therefore left out.
 */
export async function keepWhatIsHere(folders: Folders): Promise<string[]> {
  const names = await known(folders);
  const { state, env } = folders;
  return state.transact(async (tx) => {
    const found = await surveyIn(tx, folders);
    const files = await Promise.all((await state.all<FileItem>("file")).map(async ([h]) => [h, await tx.get<FileItem>("file", h)] as const));
    await forgetAccount(tx, names);
    // Owners start afresh; nothing is a mere copy any more.
    for (const [h, i] of files) if (i) tx.put("file", h, { ...i, r: {}, n: [["", env.now()]], net: undefined } satisfies FileItem);
    tx.put("meta", "totals", { waiting: { bytes: 0, files: 0 }, copies: 0 });
    const no = ((await tx.get<number>("meta", "save")) ?? 0) + 1;
    tx.put("meta", "save", no);
    for (const f of found.folders) {
      const st: FolderState = { path: f.path, seen: [{ e: null, un: 1 }], dev: "", ch: {}, f: {}, up: {}, fresh: {}, own: [], kept: [], since: env.now() };
      const made = await folders.build(tx, f.path, undefined, f.entries, f.revision + 1);
      for (const p of made.parts) if (!isConstant(p)) { await Blobs.hold(tx, p, `${f.pk}#`, false); st.own.push(p); }
      for (const [key, ref] of f.entries) {
        st.ch[key] = no;
        if ("link" in ref) continue;
        const h = hex(ref.hash);
        if (isConstant(h)) continue;
        await Blobs.hold(tx, h, `${f.pk}|${key}`, true);
        st.f[key] = h;
        st.fresh[key] = (await tx.get<FileItem>("file", h))!.s;
      }
      st.dev = hex(made.entry.bytes);
      tx.put("folder", f.pk, st);
    }
    // What nobody lists: an old version, or the listing it came from.
    for (const [h, i] of files) if (i) await Blobs.settleNote(tx, h, "");
    return found.gone;
  });
}

/** `discard`: nothing of the old account stays on this device. */
export async function discardWhatIsHere(folders: Folders): Promise<void> {
  const names = await known(folders);
  const files = (await folders.state.all("file")).map(([h]) => h);
  await folders.state.transact(async (tx) => {
    await forgetAccount(tx, names);
    for (const h of files) { tx.delete("file", h); tx.delete("data", h); }
    tx.delete("meta", "totals");
    tx.delete("meta", "conflicts");
  });
}
