/** One browser with sessions (tabs, restarts) for the suites about continuing an upload. */
import { expect } from "vitest";
import { forgetUpload, uploadFileEncrypted, type UploadFileOptions } from "../../../src/fs/large-upload.js";
import type { KeyValueStore } from "../../../src/kv/kv.js";
import { rejection } from "../../identity/helpers/portal-harness.js";
import { CHUNK, decryptChunk } from "./reader.js";
import { FakeUploads, SMALL, newIdentity, session, uniqueHost } from "./portal.js";

export const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
export const fileOf = (bytes: Uint8Array, name = "film.mp4", lastModified = 1766500000000) => new File([bytes as BlobPart], name, { lastModified });

/** A store in memory that can be looked into, and can fail or "crash" at a chosen write. */
export class Store implements KeyValueStore {
  map = new Map<string, Uint8Array>();
  writes = 0;
  before?: (kind: "put" | "add" | "delete", key: string, n: number) => void;
  private k = (key: Uint8Array) => Buffer.from(key).toString("latin1");
  private check(kind: "put" | "add" | "delete", key: Uint8Array) { const n = this.writes++; this.before?.(kind, this.k(key), n); }
  async get(key: Uint8Array) { return this.map.get(this.k(key))?.slice(); }
  async contains(key: Uint8Array) { return this.map.has(this.k(key)); }
  async put(key: Uint8Array, value: Uint8Array) { this.check("put", key); this.map.set(this.k(key), value.slice()); }
  async delete(key: Uint8Array) { this.check("delete", key); this.map.delete(this.k(key)); }
  /** Writes that a power cut could take back. */
  weak: string[] = [];
  async putIfNewer(key: Uint8Array, value: Uint8Array, isNewer: (e: Uint8Array | undefined) => boolean, o?: { durable?: boolean }) {
    this.check("add", key);
    if (!o?.durable) this.weak.push(this.k(key));
    if (!isNewer(this.map.get(this.k(key)))) return false;
    this.map.set(this.k(key), value.slice());
    return true;
  }
}

/** Sessions of one browser: the same store, identity and portal; each with its own memory. */
export async function browser(opts: { store?: KeyValueStore; host?: string } = {}) {
  const store = opts.store ?? new Store();
  const portal = new FakeUploads();
  const identity = await newIdentity();
  const host = opts.host ?? uniqueHost();
  const open = async (o: { host?: string; identity?: any } = {}) => {
    const s = await session(portal, { store, identity, host, ...o });
    return {
      ...s,
      upload: (f: Blob, u: UploadFileOptions = {}) => uploadFileEncrypted(s.api, f, u, SMALL),
      forget: (f: Blob) => forgetUpload(s.api, f),
    };
  };
  return { store: store as Store, portal, open };
}

/** Uploads until `pieces` are stored, then the browser is closed. */
export async function interrupted(b: Awaited<ReturnType<typeof browser>>, film: Blob, pieces: number) {
  const s = await b.open();
  const stop = new AbortController();
  const e = await rejection(s.upload(film, { parallel: 1, signal: stop.signal, onProgress: (p) => { if (p.uploadedPieces === pieces) stop.abort(); } }));
  expect(e.code).toBe("S5_ABORTED");
}

/**
 * The contents sent for every key and piece number: tries every request with every key ever made in
 * these sessions (also the abandoned ones) and every number. Two contents for one number are what must
 * never exist.
 */
export function numbersSent(portal: FakeUploads, pieces: number): Map<string, Set<string>> {
  const seen = new Map<string, Set<string>>();
  for (const r of portal.requests) for (const key of portal.keys) for (let n = 0; n < pieces; n++) {
    if (!decryptChunk(r.bytes.subarray(0, CHUNK + 16), Buffer.from(key, "hex"), 2 * n)) continue;
    seen.set(`${key}/${n}`, (seen.get(`${key}/${n}`) ?? new Set()).add(r.hash));
  }
  return seen;
}

export function expectOneContentPerNumber(portal: FakeUploads, pieces: number): void {
  const seen = numbersSent(portal, pieces);
  // Every piece that was sent must have been recognised; the rest are lists (a few hundred bytes).
  const contents = new Set([...seen.values()].flatMap((s) => [...s]));
  expect(portal.requests.filter((r) => r.bytes.length > 100000 && !contents.has(r.hash))).toEqual([]);
  expect(contents.size).toBeGreaterThan(0);
  for (const [number, hashes] of seen) expect([number, hashes.size]).toEqual([number, 1]);
}
