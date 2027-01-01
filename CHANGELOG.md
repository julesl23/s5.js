# Changelog

All notable changes to Enhanced s5.js will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Post-grant releases are summarised below. For exhaustive per-version notes (including production-hardening fixes across beta.2–beta.44), see [`docs/POST_GRANT_UPDATE.md`](docs/POST_GRANT_UPDATE.md).

## [0.9.0-beta.64] - 2027-01-01

Faster reading of small files. Nothing changes in what is stored, and no code has to be changed.

### Changed

- **Small files that were downloaded are kept and not downloaded again.** Until now nothing that came from a peer's address was kept, so that an unchanged file was loaded again at every
  read. In memory, and in the browser's storage; `signOut()` removes them. See [Small files are kept](docs/API.md#small-files-are-kept-beta64).
- **A slow source is no longer given up after 3 seconds.** The request goes on, and the next source, in the end the portal, is asked at once as well. Before, the
  request was dropped, a second was waited, and the portal was asked from the beginning. A file that nobody delivers can now take 10 seconds and more to fail, where it was often 4.
- **Folders open faster the first time in a session.** The wait for news about a folder that the device already knows ends as soon as every peer has answered that is connected or still connecting; before, it was always 250 ms for
  each folder on the way.

### Fixed

- **Several uploads that lose their connection at the same moment are each tried again.** They were counted as failures in a row, so that the portal was taken for busy and some were not tried again.
- **No upload is tried again while the portal is known to be in trouble.** One that was waiting for its second try sent it even if another upload had found the portal busy meanwhile, or the
  portal had asked for a pause.
- **`S5PortalError.attempts` says why an upload got no answer:** the network error's code or text is in `cause`, for example `ECONNRESET`. The message texts are unchanged.

## [0.9.0-beta.63] - 2026-12-31

A new, optional way to store. For apps that use portals nothing changes: the bundles of the other entry points are the same as in beta.62, byte for byte.

### Added

- **Experimental: `@julesl23/s5js/indexd`, storage on the user's own Sia account** (indexd, by default `https://sia.storage`), without a portal, S5 peers or a server.
  The same `FS5` with the same calls. Saves are finished when they are on the device, work offline, and are uploaded behind the app; changes from several devices are put together, and
  if two devices changed the same file, both versions are kept. Uploads run 15 seconds after the last change and when the user leaves the app; the browser asks before the page
  is closed while something is not uploaded. The Sia SDK runs in a Web Worker, so that uploads do not make the page stand still. See [indexd Backend](docs/API.md#indexd-backend-experimental).
  Needs `@siafoundation/sia-storage` 0.2.0 (an optional peer dependency). Tried out on sia.storage with Chrome and Node, not with Safari, phones or a full account.
- New dependency `@scure/bip39` (no dependencies of its own beyond the libraries already used). It is loaded by `/indexd` only.
  For apps that use portals nothing of this is contained in or loaded by the other entry points.

### Fixed (documentation)

- **The examples were wrong in many places, and nobody had ever compiled them.** README and API.md named packages that do not exist (`@s5-dev/s5js`, `s5/core`); the package is
  `@julesl23/s5js`. Some showed options and methods the library does not have. All are corrected, and a new test checks every example against the library.
- **The website said that `{ encrypt: true }` encrypts a file. There is no such option, and it was ignored: such files are stored readable.** The right one is
  `encryption: { algorithm: "xchacha20-poly1305" }`. TypeScript reports the wrong form; JavaScript does not. If your app used it, save those files again.

### Known problem

- `fs.createFile()` stores an entry without its content, in every release. Use `fs.put()`.

## [0.9.0-beta.62] - 2026-12-30

Fixes from a security review of the whole library. Nothing changes in what is stored.

### Security

- **A peer can no longer end a Node program with one message.** In every earlier release a malformed message from a connected peer ended the
  process: as an error that nothing caught, or, with msgpackr's C++ part installed (`msgpackr-extract` 3.0.3), as a crash. Messages from peers
  are now checked before they are decoded, and one that cannot be handled is dropped. Browsers were not ended by it; they logged an error.
  Until you update, use only peers you trust; against the crash alone, `MSGPACKR_NATIVE_ACCELERATION_DISABLED=true` helps.
- **Error messages no longer contain keys.** `Directory "…" does not exist`, `Parent Directory of "…" does not exist` and
  `Missing write access for …` held the folder's address, with the keys of the user's root folder in it, and a plain `get`, `list` or
  `getMetadata` of a path in a missing folder was enough to produce one. They now hold the path, in quotation marks; the words and
  `code: 'S5_PATH_NOT_FOUND'` are the same. **If such messages went into logs or an error tracker, treat those as secret:** S5.js cannot give
  an account new keys.
- Debug output (`DEBUG=s5js:*`) no longer prints write keys or addresses.
- **Two built-in peers are removed:** `s5.vup.dev` and `s5.garden`. Their domains have expired, and whoever registers one would be a
  peer of every app without its own `initialPeers`. Three built-in peers are left; none of them answered on 2026-12-29, so name your own.
- **A peer can no longer send the library to addresses inside your machine or your network.** Peers say where a blob can be fetched, and the
  library fetched from any address it was given. What came back was checked against the blob's hash, but the request was made. Refused now:
  `localhost` and every other name without a dot, `*.local`, `*.internal`, `*.lan` and similar endings, `127.…`, `10.…`, `172.16.…` to `172.31.…`, `192.168.…`, `169.254.…`, `100.64.…` to `100.127.…` and the
  IPv6 addresses of the same kinds. **If your own node hands out such addresses, set `allowPrivateDownloadAddresses: true`.** The address is
  judged as it is written; a public name that points inward is not caught. In Node a redirect is judged like the address itself; a browser
  follows redirects by its own rules. Also: only `http:` and `https:` addresses are kept, each once, at most 32 per blob and for 10,000 blobs.
- **`getThumbnail` hands out only images.** A stored thumbnail is used if it is bytes stored as `image/jpeg`, `image/png`, `image/webp`,
  `image/gif`, `image/avif` or `image/bmp`; anything else at the thumbnail's place is ignored, and the thumbnail is made again. Before, whatever was stored there came back with the type
  stored with it (a page of HTML, for example), and a number stored there made the library reserve that much memory.
- **A stored object with the key `__proto__`** can no longer change the prototype of what `fs.get` returns; the key comes back as an ordinary
  property.

### Added

- **`await s5.signOut()`** removes the user's keys, the portals' login tokens and what the device remembered of the user's folders, and closes
  the instance. Until now nothing
  removed them: on a shared computer the next person was the previous user. Other open tabs stay signed in until they are closed or
  reloaded. See [Signing out](docs/API.md#signing-out).
- `S5.create({ allowPrivateDownloadAddresses })`, see above.
- `KeyValueStore.clear?()`, optional. A store of your own needs `clear` or `delete` for `signOut()` to remove anything.

### Removed

- **The small HTTP server** (`dist/src/server.js`, `npm start`, `docs/SERVER_API.md`) of the first integration tests. It had no authentication,
  listened on every network interface and stored uploads under the identity of whoever ran it. If you run one from an earlier release, do not
  let it be reached from outside.
- **`axios`, `cors`, `express` and `node-fetch` are no longer installed with the package.** Nothing in the library used them (`express` only the
  server). An app that imports one of them without declaring it itself must now declare it.

## [0.9.0-beta.61] - 2026-12-29

Connections that die without a word, for example after a laptop has slept or changed networks. Every earlier release takes
them for open, and never opens a closed one again unless the app calls `reconnect()`.

### Fixed

- **Dead connections are found out and replaced,** and closed ones are opened again. See [reconnect()](docs/API.md#reconnect).
- **A save sent into a dead connection reaches the network,** as soon as there is a connection again and while the page is open. Before, it was
  reported as done and stayed on the device.
- **"Nobody answered" is no longer taken for "there is nothing".** Reading a folder over a dead connection now ends in `S5DirectoryLoadError` with
  `reason: 'registry-unavailable'` (retryable), as it did already with no connection at all.
- **After a loss, folders are asked for again** instead of being read from what the device stored before it.
- Downloads go to the portal after 2 s while no peer is connected, not after 10 s.

### Added

- `uploadFileEncrypted(file, { duration })`: the length of a film in seconds goes into the list of its pieces, for transcoders. Optional;
  films stored without it stay valid, and every program that reads lists can read the new ones.

### Changed

- **Remove listeners that call `reconnect()` on `'disconnected'`,** which `docs/API.md` used to recommend; S5.js does it itself, with pauses. If called right
  after a loss, `reconnect()` now waits for that next attempt.
- A save made offline is published once there is a connection, not only with the next save.
- `S5.create()` closes its connections if it fails.
- `S5.close()` ends all connections for good; the status is `disconnected` at once.
- Each new connection uses a new temporary key. (Peers forget a client when its old connection ends.)

## [0.9.0-beta.60] - 2026-12-29

Improvements to large encrypted files after the first test on a real portal: films of up to 4.2 GB came back identical with
beta.59, from Chromium, one of them after the browser was closed halfway. Nothing changes in what is stored.

### Changed

- **`openFileEncrypted` loads up to three pieces at a time** (new option `parallel`, 1 to 6), once the first one is there, and fewer on
  a slow line or while a portal is busy. It holds up to three pieces (100 MB) in memory; `parallel: 1` reads one at a time as before.
- **A peer has 8 s instead of 3 s to begin sending a piece of a film.** On the real portal every third piece took longer than 3 s, was
  given up and fetched again. New option `headersTimeoutMs` of `downloadBlobAsBytes`; the default stays 3 s.
- `uploadFileEncrypted` warns in the console, once, when the upload could not be continued after a restart, because the app's store has no
  `delete` or `putIfNewer` or the progress cannot be saved.

### Fixed

- Downloads that a busy portal refuses together count as one refusal, as uploads do since beta.59: the pause after it no longer
  grows with their number.

## [0.9.0-beta.59] - 2026-12-24

Large encrypted files. Test version: tested against simulated portals, not yet against a real one.

### Added

- **`fs.uploadFileEncrypted(file)` stores encrypted files of any size,** in pieces of up to 33 MB over the ordinary upload; portals
  need no change. With progress and cancelling. Lost connections, busy portals and slow lines are waited out; an
  upload goes on after the browser was closed (in Node only with a storage that lasts).
  `fs.openFileEncrypted(cid)` reads them as a stream, `fs.forgetUpload(file)` removes what the device remembers.
  New error `S5EncryptedFileError`. See
  [Large encrypted files](docs/API.md#large-encrypted-files-beta59).
- **New stored form, only for files over 32 MiB:** the CID names an encrypted list of the pieces. Programs that do not know it get
  the list instead of the film, so **update what reads the films first.**
- `KeyValueStore.delete` (optional); options for `uploadBlob` and `downloadBlobAsBytes`.

### Fixed

- **`uploadBlobEncrypted` with a size that is an exact multiple of 262,144 bytes** stored a last chunk that was too large, and
  `downloadAndDecryptBlob` and other readers failed with `invalid tag`. Nothing is lost: files stored that way
  can now be read by both calls. `fs.put` was not affected.
- Sizes from 2,147,483,648 bytes on were wrong in CIDs. No stored file can have one, portals take 32 MiB.
- An upload that succeeds no longer ends a pause the portal asked for while the upload was running. Requests cancelled together
  count as one failure, and uploads a busy portal refuses together as one refusal: the pause before the next save is then 2 s, no longer
  up to 60 s.
- A cancelled wait no longer keeps a Node process alive.
- `docs/API.md` gave `0x01` as the algorithm byte of encrypted CIDs; it is `0xa6`.

## [0.9.0-beta.58] - 2026-12-22

Large folders. **Update every program that writes, and pin this version exactly.**

> **Warning: the 1,000th entry of a folder destroys data in every release up to and including beta.57.** Files and
> direct subfolders are counted together. The save that adds it drops the encryption keys, times and media types of all
> files in the folder; subfolders are then answered with `does not exist`; from about 30,000 entries on, saves and
> deletes are lost although the call succeeds. **One program that is not updated is enough** to do this to a folder.
>
> **Copies made with `BatchOperations.copyDirectory` and thumbnails of encrypted images made by `putImage` or
> `getThumbnail` are stored unencrypted by beta.57 and earlier:** whoever has the address of such a copy or thumbnail can
> read it. Updating does not change what is stored. **Replacing a readable copy or thumbnail does not remove the old one
> from the portal;** only the portal's operator can do that. What to do: see
> [Readable copies and thumbnails](docs/API.md#readable-copies-and-thumbnails-from-earlier-releases).
>
> **If your app passes its own `key` for encryption: a different key for every file and every save.** With the same key
> twice, whoever has both stored contents and knows one of them can read the other. This applies to every release, this
> one included. Keys made by the library are always new. See [Encryption Key Storage](docs/API.md#encryption-key-storage).

### Fixed

- **Large folders keep every detail of every entry.** An entry in a large folder is now written by the same function as
  in a small one: key, time, media type, earlier versions, addresses of subfolders. New stored form, first element
  `"S5.pro/hamt2"`; releases up to beta.57 refuse it instead of damaging it.
- **Saves, replacements and deletes stick at every size.** Changed parts of the tree are stored children first, and the
  folder refers to the new ones only when all of them are stored. A save to a folder with 30,000 encrypted files sends
  about 250 KB instead of 1.8 MB.
- **Folders damaged by earlier releases are read as far as possible** and stored in the new form with the next save:
  subfolders come back, entries that were listed but not found are found, files that beta.55 or earlier saved next to the
  tree appear again, and of two versions of one file both are kept (`name (recovered 3f9c21ab).ext`). Keys that were
  dropped cannot be brought back.
- **Pages of `list()` advance in large folders;** `walk`, `count`, `copyDirectory` and `deleteDirectory` finish (they
  never ended). `fileCount` and `directoryCount` are right, times are numbers, an emptied large folder can be deleted.
- **`copyDirectory` keeps encrypted files encrypted,** each copy with a new key. A file that cannot be decrypted or
  encrypted again fails with an error, and nothing of it is stored. A file without a stored media type gets none invented:
  the copy of such a text was read as bytes.
- **Thumbnails of encrypted images are encrypted,** each with a new key, in `putImage` and when `getThumbnail` creates one
  later. A thumbnail that cannot be encrypted is not stored.
- **Reading a text file can no longer end a Node process.** `get` tries every text as CBOR, and in Node cbor-x handed that
  to `cbor-extract`, a decoder written in C++. Its version 2.2.0 does not check lengths: a text such as "zebra crossing at
  noon" usually ended the process at the first or second read, and no error can be caught. The JavaScript decoder that
  browsers have always used is now used in Node as well, and cbor-x is new enough to bring a corrected `cbor-extract`.
  **For older releases:** `npm ls cbor-extract` shows the version; `npm update cbor-extract` replaces 2.2.0 (2.2.1 to 2.2.3
  passed the same test). Or start Node with `CBOR_NATIVE_ACCELERATION_DISABLED=true`.
- **`delete()` answers for the attempt that counted.** It could answer `true` although nothing was removed, when its save
  was refused once and another tab had filled the folder in between.
- **`S5DirectoryLoadError.path` is the real path.** Spaces, umlauts and `?` were percent-encoded or cut off, so
  `repairDirectory(err.path)` repaired nothing.
- `getByCID` and `cidToPath` report the load error when the content was not found and a part of the tree is gone for good.
  They answered "not in the file system".
- `repairDirectory` of a subfolder works although a part of its large parent is missing.
- Large folders are found the same way with and without WebAssembly. Until beta.57 a browser that blocks it could not find
  what other browsers had saved.
- **Names are read exactly as they were stored.** Names cut in the middle of an emoji (`"Holiday photos 😀".slice(0, 16)`)
  and long names that begin with the invisible character U+FEFF came back changed. Two such files in one folder could
  become one by reading it, and the next save lost the other. What is stored under such a name stays usable by it.
- **A save below a folder whose address does not follow from its name is refused** with "Missing write access …". It was
  reported as done and lost. This concerns folders whose name was changed when it was stored (`���`), and folders linked
  from elsewhere. Reading them works. To save there again, copy the folder to a new name.
- `copyDirectory` of a folder into its own subfolder is refused; it never ended.

### Added

- `S5FileKeyLostError` (`code: 'S5_FILE_KEY_LOST'`; with `path`, `hash`, `cid`, `size`), `S5FolderFormatError`
  (`'S5_FOLDER_FORMAT'`), `S5InvalidPathError`, each with a guard (`isS5FileKeyLostError`, …).
- `S5DirectoryLoadError` reason `'link-lost'`; `repairDirectory` reason `'entries-unavailable'`.
- `detailsLost` on entries of `list()` and `getMetadata()`; `savesMayBeLost` on `getMetadata()` of a folder.
- [API.md](docs/API.md#hamt-implementation-details) describes the stored form, what can be recovered, and how old and new
  versions behave side by side.

### Changed

- **Behaviour change:** `get` throws `S5FileKeyLostError` for an encrypted file whose key was dropped; it returned
  scrambled bytes.
- **Behaviour change:** nothing new can be created under `.` or `..` (`S5InvalidPathError`). `home/..` used to reach the
  root folder.
- **Behaviour change: names that change when they are stored are refused for everything new** (`S5InvalidPathError`, before
  anything is uploaded): names with half an emoji, and names longer than 64 bytes that begin with U+FEFF. This applies to
  files and folders in `put`, `createFile`, `createDirectory`, and to such files in `copyDirectory` (counted in `failed`).
  Cut texts with `Array.from(title).slice(0, 16).join("")` instead of `title.slice(0, 16)`. The same error comes when a file
  is to be replaced or deleted by such a name and the folder holds one that only looks like it: use the name `list()` gives.
- **Behaviour change:** `copyDirectory` throws when the target is inside the source.
- `cbor-x` is pinned to exactly 1.6.9 (was `^1.6.0`), because its versions read some names and numbers differently. A
  program that still has 1.6.0 reads numbers from -4,294,967,296 to -2,147,483,649 that this version stores in objects as
  wrong, positive numbers.
- **Behaviour change:** a large folder with fields or parts this version does not know is refused with
  `S5FolderFormatError`. `walk`, `count`, `copyDirectory`, `deleteDirectory` and `cidToPath` throw for it instead of
  leaving it out.
- **Behaviour change:** public readers get an error (`'link-lost'`) below an old large folder where they got `undefined`,
  until its owner saves there.
- **Behaviour change:** while a part of a large folder cannot be loaded, saves to it fail (retryable) and write nothing.
- `list()` of a large folder has another order than in beta.57; `getMetadata().sharding.config.maxInlineEntries` is 100,
  `sharding.root` has `fileCount`.
- The documentation said that large folders match the Rust implementation (s5-rs). They do not: s5-rs has no HAMT and
  cannot read them.

### Every behaviour change since beta.47 (npm `latest` until now)

| Since | What your code will notice |
| --- | --- |
| beta.48 | A failed portal login rejects instead of going on without a login |
| beta.49 | `s5.fs` is always the same object, and folders are cached for 30 s: a read can be that far behind another device or tab (`directoryCacheTtlMs`; `{ fresh: true }` since beta.56) |
| beta.50 | A folder or file that is there but cannot be loaded throws `S5DirectoryLoadError` instead of reading as `undefined` or empty. **`retryable: true` means "try again", never "not there".** Applies to reads, saves, `walk`, copy and delete |
| beta.50 | `ensureIdentityInitialized()` throws for a root folder that is there but has neither `home` nor `archive`, instead of creating both empty |
| beta.55 | `S5.create()` rejects after 30 s without a network instead of waiting for ever; blob downloads and uploads have time limits |
| beta.56 | A linked folder without a registry entry throws (`'entry-unavailable'`); it read as absent |
| beta.56 | Without any connected peer: creating a new folder is refused; an unknown one throws `'registry-unavailable'` |
| beta.56 | `delete()` of something under a missing folder answers `false` and no longer creates that folder |
| beta.57 | Start-up with an unreadable account record succeeds in a limited state (`storageServicesStatus`); account changes, and uploads without a portal, then throw `S5StorageServicesUnavailableError`. For the old behaviour: `S5.create({ storageServices: { strict: true } })` |
| beta.57 | Uploads to a busy portal are not repeated at once; errors are `S5PortalError` with `retryAfterMs` |
| beta.57 | `readFromPublicDirectory` throws if the file is there but its content cannot be fetched |
| beta.57 | `recoverIdentityFromSeedPhrase` stores the identity only when it is complete |
| beta.58 | See "Changed" above; also `err.path` without encoding, and `delete()` answering `false` when this call removed nothing |

### Known issues

- An old large folder of which one part is gone for good can be read by name, but neither listed nor saved to.
- `copyDirectory` stores what `get` returns: JSON saved as text arrives as CBOR and reads the same, and a short text whose
  first letter looks like a CBOR length (`"ax"`) loses that letter, as `get` does. Not new.
- `getThumbnail` returns a stored thumbnail as it is, also a readable one from an earlier release.
- `DirectoryWalker` cursors cannot resume. Not new.
- `Directory "…" does not exist` messages contain the root write key. Not new; do not log them.

## [0.9.0-beta.57] - 2026-10-02

Portal load protection, after the 2026-10-02 overload of `s5.platformlessai.ai` (reported by the Fabstir v2 UI developer;
conditions from the S5 portal developer and the Platformless AI SDK developer). **Pin this version exactly** — a
`^0.9.0-beta.56` range matches it.

### Fixed

- **Never register a portal account on a guess (data loss: 69 → 2,497 accounts).** An existing account record that
  could not be read (blob unavailable, no peer to ask, P2P without a location after a restart) read as "no accounts", so
  `registerOnNewPortal` registered a new account and saved a record holding only it — overwriting the real one. Also,
  the duplicate check only looked at portals whose *login* had succeeded this session, so a 503 at login made a host
  that has an account look account-less. Now an unreadable record starts the instance **degraded**: start-up succeeds,
  account writes refuse with `S5StorageServicesUnavailableError`, and a background reload (back-off + jitter, `Retry-After`,
  at most 5 min apart) brings it back. The duplicate check reads the record. A new registration is persisted (encrypted,
  per identity) as *pending* before the request is sent, so a retry after a lost response, a failed save or an abort
  completes it instead of registering again.
- **Uploads back off.** They retried three times per portal back to back on any error, 503 included. Now a busy portal
  (429/503, or two network failures in a row — a CORS-masked 503 in a browser) is not retried in that call and enters a
  cool-down every later request honours without contacting it (`Retry-After`, else adaptive 2 s → 60 s); transient
  failures get one jittered retry; rejected ones none. The thrown error is an `S5PortalError` with the status, portal,
  reason and `retryAfterMs` (message still starts `Failed to upload blob`). The response body is now bounded too.
- **Missing blobs are remembered.** Each miss cost a 10 s P2P wait plus a portal lookup, on every read. Misses are now
  remembered per hash (120 s when every portal answered "not stored", 30 s otherwise, until the cool-down ends when busy);
  the portal download fallback honours the cool-down; the error lists every source's outcome.
- **The portal's authoritative "not stored" signal** (`404` + `X-S5-Blob-Status: not-found`) is recognised:
  `S5BlobNotFoundError` (not retryable) when every portal asked gave it; anything else stays retryable. Through FS5 it is
  `S5DirectoryLoadError` `reason: 'blob-not-found'` — a dangling entry, surfaced (not skipped) by the directory walker
  (per-entry batch failures follow `onError`; CID search and thumbnails skip the dangling branch), and repairable with
  `repairDirectory`.
- **`readFromPublicDirectory` no longer reads a missing blob as an absent file:** it throws the typed error; a file the
  directory does not hold still returns `undefined`.
- **Portal login and register are bounded** (they could hang `S5.create()` forever) and typed (`S5PortalError`, status in
  `HTTP <status>:`, the portal's text as `responseText` — it used to print a stream object). `signChallenge` throws an
  `Error`, not a string.
- An options object passed to `S5Node.downloadBlobAsBytes` no longer disables its time budget.
- The registry's first-access wait is bounded by the clock (a throttled background tab made it ~500 s).

### Added

- `AbortSignal` (`{ signal }`) on `uploadBlob`, `downloadBlobAsBytes`, `downloadByCID`, `S5.create`,
  `recoverIdentityFromSeedPhrase`, `registerOnNewPortal`, `storePortalCredentials`, `reloadStorageServices` — stops the
  request itself; rejects with `S5AbortError` (`name: 'AbortError'`, `cause` = the signal's reason; reads retryable,
  writes `outcome: 'unknown'`). One signal per call; an aborted start-up leaves nothing behind.
- `s5.storageServicesStatus`, `s5.onStorageServicesStatusChange()`, `s5.reloadStorageServices()`,
  `s5.repairStorageServices()` (guarded, lossy escape hatch), `s5.close()`.
- `S5.create` options: `portalRetry`, `storageServices` (`strict`, reload delays), `portalHints`, `blobMissCache`.
- Errors and guards: `S5PortalError`, `S5BlobUnavailableError`, `S5BlobNotFoundError`,
  `S5StorageServicesUnavailableError`, `S5AbortError`, `isS5PathNotFoundError` (`Directory "…" does not exist` and
  `Path not found: …` keep their exact text and carry `code: 'S5_PATH_NOT_FOUND'`); `User already has an account on this
  service!` carries `code: 'S5_PORTAL_ACCOUNT_EXISTS'`. No new error message contains "not found" / "does not exist".

### Changed

- **Behaviour change:** start-up with an unreadable account record succeeds degraded instead of reading "no accounts"
  (or rejecting); `strict: true` restores fail-fast. Uploads with no portal while degraded throw
  `S5StorageServicesUnavailableError` instead of "No portals available for upload".
- **Behaviour change:** `recoverIdentityFromSeedPhrase` stores the identity only once it completes.
- **Behaviour change:** `readFromPublicDirectory` throws on a held file whose blob cannot be fetched (see Fixed).

### Known issues

- In browsers the portal must expose `Retry-After` and `X-S5-Blob-Status` (`Access-Control-Expose-Headers`) and send
  CORS headers on error responses; otherwise the client falls back to its defaults (never to an immediate retry).
- The cool-down is per JS realm (not shared across browser tabs). No `AbortSignal` on FS5 `get`/`put`/`list` yet.
- Pre-existing, unchanged: the HAMT leaf encoding is lossy (beta.56; fixed in beta.58); `does not exist` messages embed the root write URI.

## [0.9.0-beta.56] - 2026-09-30

### Fixed

- **Critical data-loss fix — tabs of one origin silently overwrote each other's directory writes.** Every tab has its own registry service with a 60 s `recentWrites` cache, and all tabs share one IndexedDB registry store. A tab answered reads of a key it had written in the last 60 s from that cache, checked its own writes against it too, and wrote in a *separate* transaction from the check — so a newer entry another tab had committed was invisible to it and got overwritten. Two tabs creating RAG databases within a minute dropped each other's entry from the shared parent: a whole database disappeared from every listing. Reported by the Platformless AI SDK developer.
  - **`recentWrites` is now a floor, never an override:** a cached read returns the newer of the cached entry and the shared DB entry.
  - **The revision check and the write are one step:** a new optional `KeyValueStore.putIfNewer` runs the comparison and the write in **one IndexedDB `readwrite` transaction**, which IndexedDB serialises across every tab of the origin. `MemoryLevelStore` gets the same method behind an in-process lock (its async get/put interleave — it is *not* "trivially atomic"). Stores without the method fall back to the old non-atomic check.
  - **A refused put is never announced:** `listen()` subscribers are notified only after the store accepted the entry. This also stops a stale tab's cache from letting an *older* entry arriving over P2P **downgrade** the shared registry.
  - FS5 needed no change for the merge: `runTransactionOnDirectory` already re-reads and retries a `Revision number too low`, so a stale tab now re-applies its change on top of the other tab's instead of replacing it.
- **Writes can no longer rebuild a linked directory empty.** A directory reached through its parent's link is always published before it is linked, so a missing registry entry for it means "unavailable", not "absent". A write used to build on an empty directory and publish revision 1 over the real one; it now fails with a retryable `S5DirectoryLoadError` (`reason: 'entry-unavailable'`) and writes nothing.
- **An offline tab can no longer conclude "new identity".** With no connected peer and no local entry, a registry read is not an answer; `ensureIdentityInitialized` now rejects retryably instead of creating a fresh root.
- **Writes never decide from a stale cached directory.** Every write resolves its path fresh — `put`, `delete`, `createDirectory`, `createFile`, `BatchOperations`' existence/emptiness checks and `repairDirectory`'s checks. A write into a directory another tab had just deleted used to land in the *unlinked* directory (a silent lost write); it now re-creates it. A write into a directory another tab had just created no longer fails with `does not exist`.
- **`delete()` writes nothing when there is nothing to delete** (it used to create missing parent directories on the way), judges a directory's emptiness **fresh** (a child another tab just added no longer gets the directory deleted from under it), and never treats a **sharded** directory as empty (its inline maps are always empty — a 1000+ entry directory could be deleted with its whole subtree orphaned). `_createDirectory`'s overwrite guard uses the same predicate.
- **Sharded directories survive a round trip.** The DirV1 decoder left the nested `sharding` header as a `Map`, so every `header.sharding.root.cid` check missed it: once a directory crossed 1000 entries (auto-sharding), every fresh instance listed **0** entries, `get` returned `undefined`, and the next `put` rewrote the directory with a single file — orphaning the rest. Decode-side fix only: the bytes on disk (and Rust compatibility) are unchanged.
- `repairDirectory` (and `ensureIdentityInitialized({ repair: true })`) now repairs **only** an unretrievable blob (`reason: 'blob-unavailable'`) — a registry that briefly could not be reached can no longer lead to a healthy directory being rebuilt empty.
- A directory's registry entry is no longer rewritten in place by the download path (the blob hash was a *view* into `entry.data`, and the node rewrites its prefix byte). The same entry read differently depending on whether a download had run.
- `IDBStore.putIfNewer` observes the aborted transaction when the write itself fails (quota, …), so a failed registry write no longer leaves an unhandled rejection behind.

### Added

- **Fresh reads:** `get(path, { fresh: true })`, `list(path, { fresh: true })`, `getMetadata(path, { fresh: true })`, `FS5Advanced.pathToCID(path, { fresh: true })`. Every directory on the path is re-read from the registry; with `fresh`, `Directory "…" does not exist` is a certain absence. A fresh read that finds a newer directory evicts the stale cached copy, so later default reads never go backwards.
- **Content-addressed directory-blob cache** (in memory, per `FS5`, 8 MiB LRU): a fresh read of an unchanged directory costs one registry read and no download. A blob is addressed by its hash, so this cache cannot be stale. `repairDirectory` bypasses it — its question is whether the *network* still has the blob.
- **`S5DirectoryLoadError.reason`**: `'blob-unavailable' | 'registry-unavailable' | 'entry-unavailable'` (type `S5DirectoryLoadReason`).
- **`S5RegistryUnavailableError` / `isS5RegistryUnavailableError()`** (`code: 'S5_REGISTRY_UNAVAILABLE'`, always retryable), raised by `registryGet(pk, { requireAnswer: true })` when there is no local entry and no connected peer could be asked. The S5 protocol has no negative registry reply, so this is the one case in which "nobody answered" is certain rather than the protocol's "absent".

### Changed

- **Behaviour change — linked directory with no registry entry:** `get`/`list`/`getMetadata`/`pathToCID` throw a retryable `S5DirectoryLoadError` (`reason: 'entry-unavailable'`) where they used to return `undefined` / yield nothing / throw `Path not found`. This reverses beta.50's "no registry entry → `undefined`" for directories their parent links; a path its parent does *not* link still reads exactly as before. None of the new errors uses the wording `does not exist` or `Path not found`.
- **Behaviour change — no connected peer:** creating a *new* directory is refused (retryable) instead of writing a local-only revision 1 that nothing would ever re-broadcast. Keys already in the local/shared-IndexedDB registry are still served, so existing directories stay readable and writable offline. Cross-identity public reads keep returning `undefined`.
- With no connected peer, `registryGet(pk, { requireAnswer: true })` answers at once (the local entry, or the error) instead of waiting out the 2.5 s P2P window; and a key first read while offline is no longer marked "subscribed", so it is asked of the network once a peer is back.
- Whether a write creates missing directories is decided by a typed marker (`code: 'S5_PATH_NOT_FOUND'`) on `getKeySet`'s `Directory "…" does not exist` errors — the message itself is unchanged — instead of by matching "does not exist" in any error.
- `_updateDirectory` is transaction-first: the parent-creation walk (which re-resolved every prefix from the root on every write — O(depth²) reads) now runs only when a directory on the path is missing.

### Known issues (found during this release, not fixed)

- **The HAMT leaf encoder is lossy (fixed in beta.58):** a sharded directory stores only `hash`/`size` for a file (dropping `media_type`, `timestamp` and `extra` — including an encrypted file's key) and only `link.type`/`link.hash` for a subdirectory (dropping its public key). When a directory shards, its subdirectories become unaddressable and its encrypted files unreadable. Fixing it changes the HAMT storage encoding and needs its own plan (Rust byte-compatibility).
- Cross-device writes (P3) are still last-writer-wins without notice: the S5 protocol has no acknowledgement for a registry put.
- **Security (pre-existing):** `Directory "…" does not exist` and `Parent Directory of "…" does not exist` embed the full `fs5://write:<rootWriteKey>@…` URI, so a user's root write key reaches any log that records these errors. The message is parsed by downstream consumers, so changing it will be coordinated in a follow-up release.

## [0.9.0-beta.55] - 2026-09-02

### Fixed

- **Critical liveness fix — `S5Node.downloadBlobAsBytes` could hang forever.** The 10s budget was evaluated only *between* `while` iterations while the `fetch` inside the `for` loop carried no `AbortSignal`, so a single P2P-advertised location that accepted the connection and never responded parked the `await` indefinitely. The function neither returned nor threw. Because it never threw, the `catch` in `identity/api.ts` never fired and the **portal fallback never ran** — a working route to the data (measured at 0.2s by the reporter) was there the whole time. A process restart cleared `p2p.blobLocations`, which is why fresh discovery worked until stale locations accumulated again. Reported by the Fabstir node/bridge developer.
  - This also **disabled beta.54's repair**: `repairDirectory` and `ensureIdentityInitialized({ repair: true })` await this same call, so a directory with a stale hanging location made them hang too — the same "no way back" symptom the repair was written to cure, one layer down.
  - Every wait on the blob path is now bounded, with a deliberate **connect/read split**: a per-attempt *headers* budget (3s — the reported failure is "accepts the connection but never responds") and a separate *body* budget (60s, armed only once headers arrive). The global `timeoutMs` continues to bound the discovery loop only, so an in-flight transfer is never killed by it. A single blunt per-attempt signal would have aborted the body too and cut off slow-but-alive peers mid-transfer — trading a hang for a data-availability regression on large files.
  - The thrown message still contains `not found`, so the FS layer still types it as a **retryable `S5DirectoryLoadError`** and beta.54's contract is preserved. Covered by a dedicated seam test.
- **A definitively-unavailable blob no longer costs the full `timeoutMs`.** Once every known location had been tried, the `for` body was skipped on each pass — the loop could make no progress — yet it kept spinning on `sleep(10)` until the deadline. With a directory node fanning out to many children, that was minutes. "Still discovering" and "every known location has failed" are now distinguished: the latter gets a short `exhaustedGraceMs` (default 1000) instead of the whole budget, and the grace **resets** whenever an untried location appears, so a late-arriving healthy peer is still used. Zero discovered locations is *not* exhaustion — that is discovery, and it keeps the full budget. Safe to keep short because a failure falls through to the portal fallback (0.2s measured). Raised by the Fabstir v2 developer on top of the node developer's report.
- **`S5Node.ensureInitialized()` no longer spins forever** — it now rejects after `timeoutMs` (default 30000), with a message distinguishing "never initialised" from "initialised but not connected". **Behaviour change:** `S5.create()` on a slow or absent network now rejects instead of hanging. `src/server.ts` already raced it with its own timeout and is unaffected.
- **Portal upload and the portal download fallback are bounded too** (`src/identity/api.ts`). The fallback is the escape hatch for a hung P2P download, so it must not be able to hang itself; an unbounded upload would hang every `put()`.
- **`npm run test:run` now exits 0.** `test/connection-api.test.ts` attached its rejection assertion *after* advancing fake timers, so the rejection was momentarily unhandled — vitest exits non-zero on that even with all tests passing, which silently truncated `type-check && test:run && build` before the build ever ran.

### Added

- **`abortable(promise, signal)`** (`src/util/abortable.ts`) — settles with the promise, or rejects the moment the signal fires. Passing a signal to `fetch` *asks* a runtime to abort the socket; it does not guarantee the call returns. Every network wait on the blob path is wrapped so the guarantee is ours rather than the runtime's.

### Known limitation

- `src/account/login.ts`, `src/account/register.ts` and `src/media/wasm/loader.ts` fetches remain **unbounded**. "Every network wait is bounded" is true of the blob path, not yet of the whole library. Deliberate: the auth path is the one thing that must not wobble in a release about to be live-tested, and no auth hang has been reported.

## [0.9.0-beta.54] - 2026-09-01

> Version numbers `beta.51`–`beta.53` are deliberately skipped: they were used by a downstream consumer for local `dist/`-only patches that were never built from this source.

### Fixed

- **The documented root repair was unreachable.** `ensureIdentityInitialized` read the root *before* consulting `opts.repair`, so the read threw and the repair branch never ran — `ensureIdentityInitialized({ repair: true })`, the remedy named in the guard's own error message, behaved identically to the plain call. An identity whose registry entry existed but whose root blob was gone could not be recovered through the public API. It now recovers in place, **losslessly**: the root is rebuilt with the *existing* `home`/`archive` re-linked (their keys are deterministic), in a single registry write, and neither child is written to.

### Added

- **`fs.repairDirectory(path)`** — a path-scoped escape hatch for a directory whose blob is genuinely unretrievable (a storage outage during which the registry advanced to a revision whose blob never persisted). One directory per call, used **reactively** with the path from an observed failure. Returns a `RepairResult` (exported type).
  - **Safety property (contract):** it re-reads the directory with the cache bypassed and returns `{ repaired: false, reason: "loadable" }` without writing if the blob has come back — a 404 that was genuinely transient can never be turned into a rebuild after the fact. Other no-write outcomes are `"absent"` (no registry entry) and `"not-derivable"` (the parent links a key we would not derive, i.e. an externally-linked directory).
  - A non-root repair is **lossy but not destructive**: the lost blob held the child names, so the replacement is empty — but child keys derive from the parent write key plus the name, so re-writing a known path re-links the surviving subtree. There is deliberately no recursive or bulk repair; a lost directory's children cannot be enumerated.
  - `repairDirectory("")` subsumes the root case, and `ensureIdentityInitialized({ repair: true })` delegates to it.
- **`S5DirectoryLoadError` now names its target:** `error.path` (the *directory* that failed — `""` for the root, not the path originally requested) and `error.publicKey` (hex registry key). Without attribution a path-scoped repair is not expressible, which is why the first consumer-side workaround reached for a session-wide "treat 404 as empty" mode. Attribution is additive: `retryable` and `code` are unchanged, and sites that cannot know the path (HAMT-internal blobs, cross-identity public reads) leave it `undefined` rather than guess.

### Changed

- **No guard was relaxed.** `_fetchDirectoryMetadata` still refuses to synthesise an empty directory on a 404, and `allowEmptyOn404` is still set by no caller. Repair performs its own diagnostic read and targeted write under the existing per-directory mutex, so the strict default holds on every other path.
- `_createDirectory` gained an internal `linkIfPresent` option (used only by repair) that links to whatever already exists at a child key — including an unloadable or empty one — without writing to it. Ordinary creates keep beta.50's loud refusal on an unconfirmable child.

## [0.9.0-beta.50] - 2026-06-15

### Fixed

- **Critical data-loss fix — `ensureIdentityInitialized` no longer orphans the filesystem on a transient root-load 404.** A momentary blob 404 during a routine login could make the root load as a synthetic *empty* directory, so `ensureIdentityInitialized` saw `home`/`archive` "missing" and re-published them empty at a valid next revision — silently orphaning the entire user subtree. Fixed with three independent layers:
  - **`_fetchDirectoryMetadata` no longer fakes "empty" on a 404.** A 404 of a *known* directory blob now throws a retryable `S5DirectoryLoadError` (the legacy behaviour is gated behind an off-by-default `allowEmptyOn404` no caller sets). The transaction retry loop handles transient cases; a persistent 404 surfaces as an error, never a wipe.
  - **`ensureIdentityInitialized({ repair? })` only initialises a genuinely new root.** It heals a partial root (exactly one of `home`/`archive` present), but a root that exists yet has *neither* throws a **non-retryable** error (opt-in `{ repair: true }` heal) instead of recreating both.
  - **`_createDirectory` never overwrites a live directory** — it links to an existing non-empty directory (or refuses on a 404) instead of republishing an empty blob.

### Added

- **`S5DirectoryLoadError`** (exported from `@julesl23/s5js`, `/core`, `/advanced`) with `retryable: boolean`, stable `code === "S5_DIRECTORY_LOAD_ERROR"`, and the `isS5DirectoryLoadError()` type guard. Consumers MUST treat `retryable` as "retry with backoff", never as "absent/empty".

### Changed

- **Typed retryable errors now propagate uniformly to consumers.** `fs.get()` throws on a transient 404 of a known directory (was silent `undefined`); a genuinely-absent directory (no registry entry) still returns `undefined`. Writes (`put`/`delete`/`createDirectory`/`createFile`) reject with the same typed error via `DirectoryTransactionResult.unwrap()`. `DirectoryWalker` and `BatchOperations.copyDirectory`/`deleteDirectory` re-throw a retryable error instead of silently reporting an incomplete walk/copy/delete as success. HAMT shard-root and internal-node blob 404s, and file-content blob 404s, are typed the same way.

> Consumer-side rollout: honour `retryable` (retry/backoff, never catch-and-treat-as-empty); `connect()` must fail-and-retry rather than proceed "logged in but empty." See `docs/development/MESSAGE-S5-DEVELOPER-DATALOSS-FIX.md`.

## [0.9.0-beta.49] - 2026-05-23

### Changed

- **Directory-Metadata Cache** — `FS5._getDirectoryMetadata()` now has an instance-scoped, read-through cache keyed by the directory's registry public key. Reads sharing a path prefix fetch each ancestor **once** instead of re-walking the whole prefix over the network on every read. Measured on a real consumer page: a 6-read landing page **36s → 6.5s (5.6×)**; a multi-creator page **53 → 29 directory loads**.
  - **In-flight coalescing**: N concurrent reads of the same uncached directory share ONE network load (the cache slot holds the pending promise, populated synchronously before the first `await`).
  - **`s5.fs` is now memoized** — the getter previously returned a new `FS5` on every access, so the cache (and the per-directory mutex) only helped callers that happened to reuse one reference. It now returns a stable instance, dropped on identity recovery so a new identity never serves another's cached directories. **Behavior change:** `s5.fs === s5.fs` now holds.
  - **Correctness**: the write path's revision read bypasses the cache (`{ fresh: true }`) so each retry reads a live revision; every `registrySet` invalidates only the written directory's key (siblings/ancestors stay valid). Misses and the synthetic empty-dir-on-blob-404 are never cached.

### Added

- `directoryCacheTtlMs` option on `S5.create(...)` and `new FS5(api, identity, { directoryCacheTtlMs })` (default **30s**) to tune the cross-identity staleness window.
- 11 new tests — 9 cache (hit/coalescing, write-path correctness, miss/404/TTL policy) + 2 `s5.fs` memoization/teardown (total: **559** passing).

### Notes

- Purely additive to the public API except the `s5.fs` identity (now a stable reference); no protocol or serialization changes.
- HAMT is unaffected: the cache holds only the `DirV1` + registry entry; HAMT nodes load downstream from the returned (content-addressed, immutable) DirV1.

## [0.9.0-beta.48] - 2026-04-24

### Fixed

- **A failed portal login is no longer swallowed.** `setupAccount` logged the error and went on with `Bearer undefined`: reads worked, every upload answered 401, and `registerOnNewPortal` said "User already has an account on this service!". Now the call that starts the storage services rejects with the login's own error. (Entry added with beta.58; it was missing.)

## [0.9.0-beta.47] - 2026-04-19

### Added

- **Cross-Identity Directory Key Lookup** — `FS5.getPublicDirectoryKeyFrom(remotePubKey, subpath)` resolves the 32-byte Ed25519 registry pubkey for any sub-directory under another user's public tree. Returned pubkey is ready to pass to `api.registryListen(pk)` for push-based live subscriptions (no polling). No identity required on the caller side.
- Empty subpath (`""` or `"/"`) returns the input `remotePubKey` unchanged (pass-through).
- 8 new tests (total: 548 passing).

### Notes

- Purely additive; no breaking changes, no protocol changes.
- Returns `undefined` for missing segments, file-as-final, `fixed_hash_blake3` links, or encrypted intermediates.
- Throws on invalid `remotePubKey` length (must be exactly 32 bytes).

## [0.9.0-beta.46] - 2026-04-09

### Added

- **Cross-Identity Public Directory Read** — two new `FS5` methods enable multi-user data sharing via a shared Ed25519 public key:
  - `getPublicDirectoryKey(path)` — extract the 32-byte registry pubkey for one of your own directories (requires identity).
  - `readFromPublicDirectory(remotePubKey, subpath)` — read file content from another user's unencrypted directory tree (no identity required for the reader).
- Supports nested subpaths and both Map- and HAMT-backed directories.
- 11 new tests (total: 540 passing).

### Notes

- Purely additive; no breaking changes. FS5 child directories were already stored unencrypted, so no encryption changes were needed.

## [0.9.0-beta.45] - 2026-04-03

### Changed

- **Per-Directory Mutex** — concurrent `fs.put()` calls to the same directory now serialize via a keyed `AsyncMutex`, eliminating retry cascades (30–65s → 2–10s under contention). Different directories remain fully parallel. Zero external dependencies, automatic lock release on error.

### Added

- 123 concurrency tests and 108 mutex unit tests.

## [0.9.0-beta.1] - 2025-10-31

### Major Features - Sia Foundation Grant Implementation

This release represents the culmination of an 8-month Sia Foundation grant to enhance s5.js with a comprehensive set of features for decentralized storage applications.

#### Path-based API (Phases 2-3)
- **Added** simplified filesystem API with `get()`, `put()`, `delete()`, `list()`, and `getMetadata()` operations
- **Added** automatic path normalization and Unicode support
- **Added** CBOR-based DirV1 directory format for deterministic serialization
- **Added** CBOR encoding with a fixed order of fields (corrected in 2026: this entry said "DAG-CBOR encoding for cross-implementation compatibility"; the encoding is neither DAG-CBOR nor read by other implementations)
- **Added** cursor-based pagination for efficient large directory iteration
- **Added** directory creation and management utilities

#### HAMT Sharding (Phase 3)
- **Added** Hash Array Mapped Trie (HAMT) for scalable directory storage
- **Added** automatic sharding at 1000+ entries per directory
- **Added** 32-way branching with xxhash64 distribution
- **Added** transparent fallback between flat and sharded directories
- **Added** O(log n) performance for directories with millions of entries

#### Directory Utilities (Phase 4)
- **Added** `DirectoryWalker` class for recursive directory traversal
- **Added** configurable depth limits and filtering options
- **Added** resumable traversal with cursor support
- **Added** `BatchOperations` class for high-level copy/delete operations
- **Added** progress tracking and error handling for batch operations

#### Media Processing (Phases 5-6)
- **Added** `MediaProcessor` for image metadata extraction
- **Added** WebAssembly (WASM) based image processing with Canvas fallback
- **Added** automatic browser capability detection
- **Added** support for JPEG, PNG, WebP formats
- **Added** thumbnail generation with smart cropping
- **Added** dominant color extraction and color palette generation
- **Added** progressive image loading support
- **Added** FS5 integration: `putImage()`, `getThumbnail()`, `getImageMetadata()`, `createImageGallery()`

#### Advanced CID API (Phase 6)
- **Added** `FS5Advanced` class for content-addressed operations
- **Added** `pathToCID()` - convert filesystem paths to CIDs
- **Added** `cidToPath()` - resolve CIDs to filesystem paths
- **Added** `getByCID()` - retrieve data directly by CID
- **Added** `putByCID()` - store data with explicit CID
- **Added** CID utility functions: `formatCID()`, `parseCID()`, `verifyCID()`, `cidToString()`
- **Added** 74 comprehensive tests for CID operations

#### Bundle Optimization (Phase 6)
- **Added** modular exports for code-splitting
- **Added** `@s5-dev/s5js` - full bundle (61 KB brotli)
- **Added** `@s5-dev/s5js/core` - core functionality without media (60 KB)
- **Added** `@s5-dev/s5js/media` - media processing standalone (10 KB)
- **Added** `@s5-dev/s5js/advanced` - core + CID utilities (61 KB)
- **Achievement**: 61 KB compressed - **10× under the 700 KB grant requirement**

#### Testing & Documentation (Phases 7-8)
- **Added** 437 comprehensive tests across all features
- **Added** real S5 portal integration testing (s5.vup.cx)
- **Added** browser compatibility testing (Chrome, Firefox, Safari)
- **Added** performance benchmarks for HAMT operations
- **Added** comprehensive API documentation
- **Added** getting-started tutorial and demo scripts
- **Added** mdBook documentation for docs.sfive.net integration

### Core Improvements

#### Compatibility
- **Fixed** browser bundling by removing Node.js-specific dependencies
- **Fixed** replaced undici with native `globalThis.fetch` for universal compatibility
- **Added** support for Node.js 18+ native fetch API
- **Added** dual browser/Node.js environment support

#### Architecture
- **Added** dual MIT/Apache-2.0 licensing matching s5-rs ecosystem
- **Improved** TypeScript type definitions and IDE support
- **Improved** error handling and validation across all APIs
- **Improved** test coverage to 437 tests passing

#### Bundle Exports
- **Fixed** export architecture to properly include all functionality
- **Fixed** advanced bundle now correctly includes core features
- **Fixed** media bundle can be used standalone or lazy-loaded

### Breaking Changes

- **Path API**: New primary interface for file operations (legacy CID-based API still available)
- **Directory Format**: Uses DirV1 CBOR format (not compatible with old MessagePack format)
- **Package Name**: Published as `@s5-dev/s5js` (replaces `s5-js`)
- **Node.js**: Requires Node.js 20+ (for native fetch support)

### Grant Context

This release fulfills Milestones 2-8 of the Sia Foundation grant for Enhanced s5.js:
- **Month 2-3**: Path-based API and HAMT integration
- **Month 4**: Directory utilities (walker, batch operations)
- **Month 5**: Media processing foundation
- **Month 6**: Advanced media features and CID API
- **Month 7**: Testing and performance validation
- **Month 8**: Documentation and upstream integration

**Total Grant Value**: $49,600 USD (8 months × $6,200/month)

### Performance

- **HAMT Sharding**: O(log n) operations on directories with millions of entries
- **Bundle Size**: 61 KB (brotli) - 10× under budget
- **Cursor Pagination**: Memory-efficient iteration over large directories
- **Media Processing**: Thumbnail generation in ~50ms (WASM) or ~100ms (Canvas)

### Known Limitations

- Browser tests require Python 3 for local HTTP server
- WebAssembly media processing requires modern browser support
- HAMT sharding threshold set at 1000 entries (configurable)

### Contributors

- **Jules Lai (julesl23)** - Grant implementation
- **redsolver** - Original s5.js architecture and guidance
- **Lume Web** - S5 protocol development

### Links

- **Grant Proposal**: [Sia Foundation Grant - Enhanced s5.js](docs/grant/Sia%20Standard%20Grant%20-%20Enhanced%20s5_js.md)
- **API Documentation**: [docs/API.md](docs/API.md)
- **Design Documents**:
  - [Enhanced S5.js - Revised Code Design](docs/design/Enhanced%20S5_js%20-%20Revised%20Code%20Design.md)
  - [Enhanced S5.js - Revised Code Design - Part II](docs/design/Enhanced%20S5_js%20-%20Revised%20Code%20Design%20-%20part%20II.md)
- **Testing Guide**: [docs/testing/MILESTONE5_TESTING_GUIDE.md](docs/testing/MILESTONE5_TESTING_GUIDE.md)
- **Bundle Analysis**: [docs/BUNDLE_ANALYSIS.md](docs/BUNDLE_ANALYSIS.md)
- **Benchmarks**: [docs/BENCHMARKS.md](docs/BENCHMARKS.md)

---

## Pre-Grant History

For changes prior to the Enhanced s5.js grant project, see the original s5.js repository history.
