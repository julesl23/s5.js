/** What the app learns after a save: status, events, and why uploading has stopped (D5.9). */
import type { FreeingSpace } from "./errors.js";

export type BlockedReason =
  | "offline" | "indexer-unavailable" | "storage-full" | "approval-withdrawn" | "account-emptied" | "access-refused"
  | "clock" | "update-required" | "folder-unreadable" | "local-storage" | "too-slow" | "write-conflict";

export interface Blocked {
  reason: BlockedReason;
  /** The folder, with `folder-unreadable`. */
  path?: string;
}

export interface IndexdStatus {
  online: boolean;
  waiting: { folders: number; files: number; bytes: number; limitBytes: number; /** ms since 1970 */ since?: number };
  uploading: boolean;
  lastUploadAt?: number;
  /** Why nothing is uploaded at the moment. The changes stay on this device. */
  blocked?: Blocked;
  storage: { full: boolean; reserveBytes?: number; freeing: FreeingSpace[] };
  localStorage: { kind: "indexeddb" | "directory" | "memory"; /** `false`: the browser may delete it. `undefined`: not known. */ persistent?: boolean };
}

export type IndexdEvent =
  | { type: "waiting" }
  | { type: "uploaded"; paths: string[]; remaining: number }
  | { type: "upload-blocked"; reason: BlockedReason; error: Error; path?: string; filesHere?: number; filesNotUploaded?: number; filesGone?: number }
  | { type: "upload-resumed" }
  | ({ type: "space-freeing" } & FreeingSpace)
  /** Both devices had changed `path`; this device's version is beside it as `copyPath`. Without `copyPath`: a delete was not carried out. */
  | { type: "conflict"; path: string; copyPath?: string }
  | { type: "write-superseded"; path: string; publicKey: string; mine: string; head: string }
  | { type: "folders-changed"; paths: string[] }
  | { type: "cleanup-stopped"; reason: "newer-release" | "folder-unreadable"; publicKey?: string };

export class Events {
  private readonly listeners = new Set<(e: IndexdEvent) => void>();
  get heard(): boolean { return this.listeners.size > 0; }
  on(listener: (e: IndexdEvent) => void): () => void { this.listeners.add(listener); return () => void this.listeners.delete(listener); }
  emit(e: IndexdEvent): void {
    for (const l of [...this.listeners]) {
      // A mistake in the app's listener must not stop an upload; it is reported where such mistakes are.
      try { l(e); } catch (error) { queueMicrotask(() => { throw error; }); }
    }
  }
}
