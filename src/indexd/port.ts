/**
 * The only view of Sia the rest of this module has (D1.3): our own types, no type of the SDK.
 * Implemented by `sia-adapter.ts` for the real thing and by the fake indexer in the tests.
 *
 * Every failure is a `PortError` (see `classifyFailure`). Object IDs are hex, times are milliseconds
 * since 1970 by the INDEXER's clock.
 */
import type { Profile } from "./assumed.js";

/** Place in the event feed. Events come ordered by `(at, id)`. */
export interface FeedCursor {
  at: number;
  id: string;
}

/** One line of the feed. There is one per object; it moves to a later place when the object changes. */
export interface FeedEvent extends FeedCursor {
  deleted: boolean;
  /** Missing when deleted. */
  object?: { size: number; metadata: Uint8Array; createdAt: number };
}

/** A part of a slab that an object uses. */
export interface SlabPart {
  /** The same for every object that shares the slab. */
  slab: string;
  length: number;
  /** What the slab takes from the account. */
  slabBytes: number;
}

export interface PortAccount {
  /** The limit that counts for this app. */
  maxBytes: number;
  usedBytes: number;
  remainingBytes: number;
}

/** An object whose data has been sent and that is not pinned yet. Opaque; belongs to the port that made it. */
export interface SentObject {
  readonly id: string;
  readonly size: number;
}

export interface Upload {
  data: Uint8Array;
  metadata: Uint8Array;
}

export interface SiaPort {
  /** The feed behind `after` (from the beginning without it), at most `limit` lines. */
  list(after: FeedCursor | undefined, limit: number, signal?: AbortSignal): Promise<FeedEvent[]>;
  /** The same lines with the slabs of the objects that are there. */
  listSlabs(after: FeedCursor | undefined, limit: number, signal?: AbortSignal): Promise<Array<FeedCursor & { slabs?: SlabPart[] }>>;
  /** Is the object there? Asks the indexer directly, not the feed. */
  exists(id: string, signal?: AbortSignal): Promise<boolean>;
  read(id: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Send data in packed form; one object for each item, none of them pinned. Items must not be empty. */
  send(items: Upload[], profile: Profile, signal?: AbortSignal): Promise<SentObject[]>;
  /** Make a sent object part of the account. Pinning it again changes nothing. */
  pin(object: SentObject, signal?: AbortSignal): Promise<void>;
  /** Pin an object that is there once more. Changes nothing, but its feed line gets a new place, and that says what time it is at the indexer. */
  touch(id: string, signal?: AbortSignal): Promise<void>;
  /** Rejects with `gone` if it is not there. */
  remove(id: string, signal?: AbortSignal): Promise<void>;
  /** Release slabs that no object uses; without `before` only those the indexer calls old (72 h). */
  prune(before?: number, signal?: AbortSignal): Promise<void>;
  account(signal?: AbortSignal): Promise<PortAccount>;
  close?(): void;
}

/** Name and address of the app, as the user sees it when approving. */
export interface IndexdApp {
  /** 64 hex characters, made once with `generateAppId()` and never changed: another ID means other, empty storage. */
  id: string;
  name: string;
  description: string;
  serviceUrl: string;
  logoUrl?: string;
  callbackUrl?: string;
}

export interface ApprovalRequest {
  url: string;
  /** Resolves when the user has approved; rejects with `rejected` or `expired`. */
  approved(signal?: AbortSignal): Promise<{
    /** Register this app for the user. The App Key is 32 secret bytes. */
    register(phrase: string): Promise<{ port: SiaPort; appKey: Uint8Array }>;
  }>;
}

/** How connections are made. One for each app and indexer. */
export interface SiaConnector {
  /** Throws if the SDK does not take this phrase. */
  checkPhrase(phrase: string): void | Promise<void>;
  /** `undefined`: the indexer does not accept the key (withdrawn, or this device's clock is wrong). */
  connect(appKey: Uint8Array, signal?: AbortSignal): Promise<SiaPort | undefined>;
  /** A port that does not ask the indexer first, for opening without a connection. */
  requestApproval(signal?: AbortSignal): Promise<ApprovalRequest>;
  /** Give up everything that was made with it. */
  close?(): void;
}
