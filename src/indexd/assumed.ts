/**
 * Everything the indexd backend takes for granted about sia.storage.
 *
 * Written from the source of indexd (`f441bab`) and of the Sia SDK (`aa48f77`), and MEASURED on
 * sia.storage on 2026-12-30/31 (`docs/development/PHASE0_INDEXD_RESULTS.md`; Q1 to Q8 are the questions
 * of the plan, section 6). What is still ASSUMED says so. Kept here and nowhere else, so that a change
 * of the service changes this file and little more.
 * The behaviour of the server itself is modelled in `test/indexd/helpers/fake-indexer.ts`.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const MiB = 1024 * 1024;

/** MEASURED (Q1): one shard. An upload takes `data x 4 MiB` of the account for each slab it begins. */
export const SHARD_BYTES = 4 * MiB;

export interface Profile {
  readonly data: number;
  readonly parity: number;
}

/** The profile the Sia SDK uses if none is given. */
export const DEFAULT_PROFILE: Profile = { data: 10, parity: 20 };

/**
 * MEASURED (Q1): sia.storage accepts 3+9, the smallest profile the SDK allows. If that ever changes, set this
 * to `DEFAULT_PROFILE`: uploads of any size then take 40 MiB (the reserve and the group limit follow
 * by themselves), and `UPLOAD_EVERY_MS` goes back to the owner with new figures (OD9).
 */
export const SMALL_PROFILE: Profile = { data: 3, parity: 9 };

/** Up to this much goes up in small slabs, more in default ones (D6.2; two small slabs). */
export const SMALL_UPLOAD_MAX = 24 * MiB;

/** What an upload of `bytes` takes from the account (MEASURED, Q1: counted per slab, before redundancy). */
export const slabBytes = (p: Profile): number => p.data * SHARD_BYTES;
export const profileFor = (bytes: number): Profile => (bytes <= SMALL_UPLOAD_MAX ? SMALL_PROFILE : DEFAULT_PROFILE);
export const slabsFor = (bytes: number, p: Profile = profileFor(bytes)): number => Math.max(1, Math.ceil(bytes / slabBytes(p)));
/** What it has to send: every shard in full. MEASURED (Q2): really 57 to 79 MiB instead of 48 at 3+9, because the SDK also tries further hosts. */
export const sentBytes = (bytes: number, p: Profile = profileFor(bytes)): number =>
  slabsFor(bytes, p) * (p.data + p.parity) * SHARD_BYTES;

/**
 * MEASURED (Q3 d): an object that is pinned is in the listing after 0.8 s (once 2.6 s), one that is pinned again
 * was missing for 1.6 s at the most. "Not there" is believed only after two looks this far apart (D4.3). Never below 5000.
 */
export const SETTLE_MS = 5000;

/** MEASURED (Q2: 120 MiB took 12 to 22 s at about 150 Mbit/s): the most one group holds, and how long it may take to send (D5.6). */
export const GROUP_MAX_BYTES = 120 * MiB;
export const GROUP_MAX_SEND_MS = 3 * MINUTE;

/** Decided by the owner (OD21, OD25): 5 minutes while somebody works without a break; whoever stops does not wait for it. */
export const UPLOAD_EVERY_MS = 5 * MINUTE;
export const UPLOAD_EVERY_METERED_MS = 60 * MINUTE;
export const UPLOAD_EVERY_MIN_MS = 5 * MINUTE;

/** MEASURED (Q8, 15 minutes): an upload that was sent long ago can still be pinned, and its age counts from the pin. If not: `false`, and files too large for a group are refused. */
export const SEND_LARGE_FILES_AHEAD = true;

/** MEASURED in Chrome on a desktop (Q8), ASSUMED for Safari and phones: an upload goes on when the page is hidden. If not: `false`. */
export const UPLOAD_ON_LEAVE = true;

/**
 * MEASURED (Q6, Q8) for minutes, ASSUMED for longer (`q8-later.mjs nextday`): the delete event of an object stays in the feed as long as the account exists,
 * and an emptied account has none of the old one's. The check "still the same account?" rests on
 * this alone (D5.6). If it does not hold, that check goes back to the owner.
 */
export const DELETE_EVENTS_STAY = true;

/** MEASURED (Q5): space comes back at once with the last object of a slab, and `pruneSlabs()` releases what was never pinned. */
export const FREED_WITH_LAST_OBJECT = true;

/** MEASURED (Q6): how long an approval request is valid. The SDK does not say. */
export const APPROVAL_VALID_MS = 10 * MINUTE;
/** How long a removed app's account refuses everything before it is really gone. MEASURED (Q6): refused after 1 minute, free after 16. */
export const REMOVAL_TAKES_MS = 15 * MINUTE;

/** The most events one page of the listing holds (indexd: at most 500). */
export const LIST_PAGE = 500;
/** More lines that count than this are not believed (SR5): objects that are there, and deletes of objects this device knows. */
export const LIST_MAX = 1_000_000;
/**
 * More lines than this in all are not believed. Delete lines stay for ever, so a real account grows: about 70,000 a
 * year for a device that is used all day, 600,000 for a server that uploads every 5 minutes. A new device reads them
 * all once, 500 at a time (Q2 measures how long a page takes).
 */
export const LIST_SEEN_MAX = 50_000_000;
/** Pins and deletes at a time (MEASURED, Q2: no limit is hit). */
export const REQUESTS_AT_ONCE = 8;

/** Time limits for one request, so that a server that never answers cannot stop anything (Q2). */
export const REQUEST_MS = 30_000;
export const READ_MS = 2 * MINUTE;
export const SEND_LARGE_MS = 24 * HOUR;

/**
 * MEASURED (Q6): how the SDK's error texts tell failures apart; the texts themselves are in `errors.test.ts`.
 * ASSUMED: the two for full storage (never reached), and the statuses 403 and 451 without a known text. Checked in this order, against the whole text.
 */
export const FAILURE_TEXTS: ReadonlyArray<readonly [RegExp, FailureKind]> = [
  [/account storage limit exceeded/i, "account-full"],
  [/app storage limit exceeded/i, "app-full"],
  [/key has no remaining uses/i, "app-limit"],
  [/unknown account|account not found/i, "withdrawn"],
  [/invalid signature|invalid "s[csv]" parameter/i, "clock"],
  // More than 5 minutes ahead: everything works except uploads (measured 2026-12-30).
  [/upload time is in the future/i, "clock"],
  [/user rejected connection request/i, "rejected"],
  [/request expired/i, "expired"],
  [/object not found/i, "gone"],
];
/** The same for a status code, when no text matched. */
export const FAILURE_STATUS: Readonly<Record<number, FailureKind>> = {
  401: "refused",
  403: "forbidden",
  404: "gone",
  451: "held",
};

export type FailureKind =
  /** The connection, the server or a host failed; or anything not recognised. Trying again may help. */
  | "unavailable"
  /** The object is not in the account. */
  | "gone"
  /** Under a legal hold, or blocked: neither deleted nor readable. */
  | "held"
  | "app-full"
  | "account-full"
  /** 403 without a known text: ask `account()` whether it is the space (D9). */
  | "forbidden"
  | "app-limit"
  | "withdrawn"
  | "clock"
  /** 401 without a known text. */
  | "refused"
  | "rejected"
  | "expired";
