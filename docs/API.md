# Enhanced S5.js Path-Based API Documentation

## Table of Contents

- [Enhanced S5.js Path-Based API Documentation](#enhanced-s5js-path-based-api-documentation)
  - [Table of Contents](#table-of-contents)
  - [Overview](#overview)
  - [Installation](#installation)
  - [Quick Start](#quick-start)
  - [Connection API](#connection-api)
    - [getConnectionStatus()](#getconnectionstatus)
    - [onConnectionChange(callback)](#onconnectionchangecallback)
    - [reconnect()](#reconnect)
  - [Core API Methods](#core-api-methods)
    - [get(path, options?)](#getpath-options)
      - [Parameters](#parameters)
      - [Returns](#returns)
      - [Data Decoding](#data-decoding)
      - [Example](#example)
    - [put(path, data, options?)](#putpath-data-options)
      - [Parameters](#parameters-1)
      - [Automatic Encoding](#automatic-encoding)
      - [Example](#example-1)
    - [getMetadata(path)](#getmetadatapath)
      - [Parameters](#parameters-2)
      - [Returns](#returns-1)
      - [File Metadata](#file-metadata)
      - [Directory Metadata](#directory-metadata)
      - [Example](#example-2)
    - [delete(path)](#deletepath)
      - [Parameters](#parameters-3)
      - [Returns](#returns-2)
      - [Notes](#notes)
      - [Example](#example-3)
    - [list(path, options?)](#listpath-options)
      - [Parameters](#parameters-4)
      - [Yields](#yields)
      - [Example](#example-4)
  - [Encryption](#encryption)
    - [Overview](#overview-1)
    - [Basic Usage](#basic-usage)
    - [User-Provided Encryption Keys](#user-provided-encryption-keys)
    - [Encryption Examples](#encryption-examples)
    - [How Encryption Works](#how-encryption-works)
    - [Security Considerations](#security-considerations)
    - [Encryption Metadata](#encryption-metadata)
    - [Performance Impact](#performance-impact)
    - [Limitations](#limitations-1)
  - [Types and Interfaces](#types-and-interfaces)
    - [PutOptions](#putoptions)
    - [GetOptions](#getoptions)
    - [ListOptions](#listoptions)
    - [ListResult](#listresult)
  - [Path Resolution](#path-resolution)
  - [Cursor-Based Pagination](#cursor-based-pagination)
    - [How Cursors Work](#how-cursors-work)
    - [Pagination Example](#pagination-example)
    - [Cursor Stability](#cursor-stability)
  - [Error Handling](#error-handling)
    - [Common Errors](#common-errors)
    - [Unavailable Directories — `S5DirectoryLoadError`](#unavailable-directories--s5directoryloaderror)
    - [repairDirectory(path)](#repairdirectorypath)
    - [Invalid Cursor Errors](#invalid-cursor-errors)
  - [Examples](#examples)
    - [File Management](#file-management)
    - [Batch Operations with Progress](#batch-operations-with-progress)
    - [Clean-up Operations](#clean-up-operations)
  - [Blob Upload Methods](#blob-upload-methods)
    - [Large encrypted files](#large-encrypted-files-beta59)
  - [Integration with FS5 Class Methods](#integration-with-fs5-class-methods)
  - [Best Practices](#best-practices)
  - [Limitations](#limitations)
  - [HAMT (Hash Array Mapped Trie) Support](#hamt-hash-array-mapped-trie-support)
    - [How HAMT Works](#how-hamt-works)
    - [HAMT Behavior](#hamt-behavior)
    - [Working with Large Directories](#working-with-large-directories)
    - [HAMT Implementation Details](#hamt-implementation-details)
    - [Folders damaged by earlier releases](#folders-damaged-by-earlier-releases)
    - [Old and new versions side by side](#old-and-new-versions-side-by-side)
  - [Directory Utilities (Phase 4)](#directory-utilities-phase-4)
    - [DirectoryWalker](#directorywalker)
    - [BatchOperations](#batchoperations)
    - [Directory Utility Examples](#directory-utility-examples)
  - [Media Processing (Phase 5)](#media-processing-phase-5)
    - [MediaProcessor](#mediaprocessor)
    - [Image Metadata Extraction](#image-metadata-extraction)
    - [Browser Compatibility Detection](#browser-compatibility-detection)
    - [Processing Strategies](#processing-strategies)
    - [Lazy Loading and Code Splitting](#lazy-loading-and-code-splitting)
    - [Media Processing Examples](#media-processing-examples)
  - [Cross-Identity Public Directory Access](#cross-identity-public-directory-access-beta46-beta47)
    - [getPublicDirectoryKey()](#getpublicdirectorykey)
    - [readFromPublicDirectory()](#readfrompublicdirectory)
    - [getPublicDirectoryKeyFrom()](#getpublicdirectorykeyfrom)
  - [indexd Backend (experimental)](#indexd-backend-experimental)
  - [Performance Considerations](#performance-considerations)
  - [Performance Testing](#performance-testing)
  - [Bundle Size Optimization](#bundle-size-optimization)
  - [Next Steps](#next-steps)

## Overview

The Enhanced S5.js Path-Based API provides developer-friendly methods for file and directory operations on the S5 decentralised storage network. This implementation uses a **new data format**:

- **CBOR serialization** instead of MessagePack
- **DirV1 specification** with deterministic encoding
- **No backward compatibility** with old S5 data formats

The API offers an intuitive interface using familiar path syntax while implementing this clean, new format.

## Installation

The enhanced path-based API features are currently in development as part of a Sia Foundation grant project.

**For production use:**

```bash
npm install @julesl23/s5js
```

**To try the enhanced features:**

- Clone from: https://github.com/julesl23/s5.js
- See the [Development Setup](#development-setup) section for build instructions

**Status**: These features are pending review and have not been merged into the main S5.js repository.

## Quick Start

```typescript
import { S5 } from "@julesl23/s5js";

// Create S5 instance and connect to peers
const s5 = await S5.create({
  initialPeers: [
    "wss://z2DWuPbL5pweybXnEB618pMnV58ECj2VPDNfVGm3tFqBvjF@s5.ninja/s5/p2p"
  ]
});

// Generate a new seed phrase
const seedPhrase = s5.generateSeedPhrase();

// Or recover from existing seed phrase
await s5.recoverIdentityFromSeedPhrase(seedPhrase);

// Register on S5 portal (s5.vup.cx supports the new API)
await s5.registerOnNewPortal("https://s5.vup.cx");

// Initialize filesystem (creates home and archive directories)
await s5.fs.ensureIdentityInitialized();

// Store data
await s5.fs.put("home/documents/hello.txt", "Hello, S5!");

// Retrieve data
const content = await s5.fs.get("home/documents/hello.txt");
console.log(content); // "Hello, S5!"

// List directory contents
for await (const item of s5.fs.list("home/documents")) {
  console.log(`${item.type}: ${item.name}`);
}
```

### Options for the network

| Option of `S5.create()` | Meaning |
|---|---|
| `initialPeers` | The peers to connect to. **Name your own:** the three built-in ones belong to others, and none of them answered when last tried (2026-12-29) |
| `allowPrivateDownloadAddresses` | Peers say where a file can be downloaded. Addresses inside the machine or its own network (`localhost`, `10.…`, `192.168.…`, `169.254.…` and the like) are refused unless this is `true`. Needed only if your own S5 node hands out such addresses, for example in development. A name that DNS points inward is not caught. In Node a redirect is judged like the address itself |

### Signing out

```typescript
await s5.signOut();
```

Removes the user's keys and the portals' login tokens from this device and closes the instance. The next `S5.create()` finds nobody signed in, and the
seed phrase is needed again. Nothing on the network or at a portal is deleted. **Other tabs that are open stay signed in** until they are closed or reloaded.
Until `signOut()` is called, the keys and tokens are in the browser's storage, unencrypted: every script on your page can read them.

Also removed is what the device remembered of the network (which folders the user opened, and since beta.64 the small files kept there, see
[Small files are kept](#small-files-are-kept-beta64)), the progress of unfinished uploads and accounts not
saved yet. A save that has not reached the network is lost, so call it when your app's saves are done. The instance is finished afterwards: make
a new one to sign in again. A `KeyValueStore` of your own needs `clear` or `delete`; with neither, the call
rejects and the keys are still on the device.

## Connection API

The Connection API provides methods for monitoring and managing WebSocket connections to the S5 peer-to-peer network. This is particularly useful for mobile applications where connections can be interrupted by background tabs, network switching, or device sleep.

### ConnectionStatus Type

```typescript
type ConnectionStatus = 'connected' | 'connecting' | 'disconnected';
```

- **`connected`**: At least one peer has completed the handshake
- **`connecting`**: At least one peer socket is open but handshake not complete
- **`disconnected`**: No peers or all sockets closed

### getConnectionStatus()

Get the current connection status to the S5 network.

```typescript
getConnectionStatus(): ConnectionStatus
```

#### Returns

- `'connected'` if at least one peer has completed handshake
- `'connecting'` if at least one peer socket is open but handshake not complete
- `'disconnected'` if no peers or all sockets closed

#### Example

```typescript
const s5 = await S5.create({ initialPeers: [...] });

const status = s5.getConnectionStatus();
console.log(`Current status: ${status}`);

if (status === 'disconnected') {
  console.log('Not connected to network');
} else if (status === 'connecting') {
  console.log('Connection in progress...');
} else {
  console.log('Connected and ready');
}
```

### onConnectionChange(callback)

Subscribe to connection status changes. The callback is called immediately with the current status, then again whenever the status changes.

```typescript
onConnectionChange(callback: (status: ConnectionStatus) => void): () => void
```

#### Parameters

- **callback** `(status: ConnectionStatus) => void`: Function called when connection status changes

#### Returns

- Unsubscribe function that removes the listener when called

#### Example

```typescript
const s5 = await S5.create({ initialPeers: [...] });

// Subscribe to changes
const unsubscribe = s5.onConnectionChange((status) => {
  console.log(`Connection status: ${status}`);

  if (status === 'disconnected') {
    showOfflineIndicator();
  } else if (status === 'connected') {
    hideOfflineIndicator();
  }
});

// Later: stop listening
unsubscribe();
```

#### Multiple Listeners

Multiple listeners can subscribe independently:

```typescript
// UI listener
const unsubscribe1 = s5.onConnectionChange((status) => {
  updateStatusBadge(status);
});

// Analytics listener
const unsubscribe2 = s5.onConnectionChange((status) => {
  trackConnectionEvent(status);
});

// Cleanup both
unsubscribe1();
unsubscribe2();
```

#### Error Isolation

Listener errors are isolated - one failing listener won't break others:

```typescript
s5.onConnectionChange((status) => {
  throw new Error('This error is caught');
});

s5.onConnectionChange((status) => {
  // This still runs even if above listener throws
  console.log(status);
});
```

### reconnect()

Force reconnection to the S5 network. Closes all existing connections and re-establishes them to the initial peer URIs.

**Since beta.61 S5.js does this by itself,** and an app rarely needs this call:

- A connection that is dead but still looks open (after sleep, or a change of network) is found out: after a minute without any message, when
  something is asked after 20 s of silence, and at once when the browser reports `online`. A peer then has 5 s to answer.
- Lost connections are opened again, after 1 s at first, then less and less often, at least once a minute (every 5 minutes for a peer that never answered).
  `onConnectionChange` reports the loss and the success, not the attempts.
- Questions of the last 10 s are asked again on the new connection, and a save is sent to each peer again until it has handled it. This holds as long as
  the page is open.
- **A save made offline is published as soon as there is a connection,** no longer only with the next save. If another device has saved
  the same folder meanwhile, the save with the higher revision wins, as always; the other one is lost.
- `s5.close()` ends all of it.

```typescript
async reconnect(): Promise<void>
```

#### Throws

- `Error` if reconnection fails after 10 second timeout

#### Example

```typescript
const s5 = await S5.create({ initialPeers: [...] });

// A "Try again" button
button.onclick = async () => {
  try {
    await s5.reconnect();
  } catch (error) {
    console.error('Reconnection failed:', error.message); // S5.js goes on trying by itself
  }
};
```

Up to beta.60 this page showed a listener that calls `reconnect()` on every `'disconnected'`. It is not needed any more and can be removed. If
your app still has it, it does no harm: S5.js then waits for its own next attempt.

#### Manual Reconnection

Not needed since beta.61: S5.js checks its connections itself when a page becomes visible again. For earlier releases:

```typescript
// Force reconnect (e.g., when app returns to foreground)
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    if (s5.getConnectionStatus() === 'disconnected') {
      try {
        await s5.reconnect();
      } catch (error) {
        console.error('Failed to reconnect:', error);
      }
    }
  }
});
```

#### Concurrent Calls

Concurrent `reconnect()` calls are handled safely - subsequent calls wait for the first to complete:

```typescript
// These don't create duplicate connections
const promise1 = s5.reconnect();
const promise2 = s5.reconnect();

await Promise.all([promise1, promise2]); // Both resolve when first completes
```

## Identity & Signing API

The Identity & Signing API provides methods for cryptographic signing and portal authentication. This enables backend-mediated registration flows where a server with a master token handles portal registration while the browser holds the signing keys.

### getSigningPublicKey(seed?)

Get the Ed25519 public key for signing operations.

```typescript
async getSigningPublicKey(seed?: string): Promise<string>
```

#### Parameters

- **seed** (optional string): Base64url-encoded seed for purpose-specific key derivation
  - If omitted: Returns the identity's main signing public key
  - If provided: Derives a purpose-specific keypair (e.g., for portal auth)

#### Returns

- Base64url-encoded Ed25519 public key with multikey prefix (0xed)

#### Example

```typescript
// Main signing key
const mainPubKey = await s5.getSigningPublicKey();

// Purpose-specific key for portal registration
const seed = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
const portalPubKey = await s5.getSigningPublicKey(seed);
```

### sign(data, seed?)

Sign data with the identity's Ed25519 signing key.

```typescript
async sign(data: Uint8Array, seed?: string): Promise<string>
```

#### Parameters

- **data** (Uint8Array): The data to sign
- **seed** (optional string): Base64url-encoded seed for purpose-specific key derivation

#### Returns

- Base64url-encoded Ed25519 signature (already encoded, do NOT encode again)

#### Example

```typescript
const message = new TextEncoder().encode("Hello, S5!");
const signature = await s5.sign(message);

// With purpose-specific key
const signature2 = await s5.sign(message, seed);
```

### setPortalAuth(portalUrl, authToken)

Set portal auth token for immediate use in the current session. Does NOT persist the token.

> **Do not call this before `storePortalCredentials` for the same portal.** That call is then refused with
> `User already has an account on this service!`, and the account is not saved. `storePortalCredentials` also makes the
> token usable at once, so `setPortalAuth` is only for sessions whose account you do not want to save.

```typescript
setPortalAuth(portalUrl: string, authToken: string): void
```

#### Parameters

- **portalUrl** (string): The portal URL (e.g., `'https://s5.example.com'`)
- **authToken** (string): The auth token for uploads

#### Example

```typescript
// After receiving authToken from backend
s5.setPortalAuth('https://s5.example.com', authToken);

// Now uploads work immediately
await s5.fs.put('home/file.txt', 'Hello!');
```

### storePortalCredentials(portalUrl, seed, authToken)

Store portal credentials for persistence across sessions AND configure for immediate use.

Refused with `User already has an account on this service!` when another account for this portal is already saved, or
when `setPortalAuth` was called for it before.

```typescript
async storePortalCredentials(
  portalUrl: string,
  seed: string,
  authToken: string
): Promise<void>
```

#### Parameters

- **portalUrl** (string): The portal URL
- **seed** (string): Base64url-encoded seed used for key derivation
- **authToken** (string): The auth token from registration

#### Example

```typescript
// After backend-mediated registration completes
await s5.storePortalCredentials(
  'https://s5.example.com',
  seed,
  authToken
);
```

### Challenge Type Constants

Exported constants for portal challenge-response authentication:

```typescript
import { CHALLENGE_TYPE_REGISTER, CHALLENGE_TYPE_LOGIN } from '@julesl23/s5js';

// CHALLENGE_TYPE_REGISTER = 1 (for new account registration)
// CHALLENGE_TYPE_LOGIN = 2 (for existing account login)
```

### Backend-Mediated Registration Flow

Complete example of secure portal registration where the master token stays server-side.

**Register only if the user has no saved account.** Otherwise every sign-in adds an account to the portal.

```typescript
// === BROWSER ===
import { S5, CHALLENGE_TYPE_REGISTER } from '@julesl23/s5js';

const portalUrl = 'https://s5.example.com';
const s5 = await S5.create({ portalHints: [portalUrl] });
await s5.recoverIdentityFromSeedPhrase(seedPhrase); // reads the saved account and logs in to it

// Ask first (beta.57 and later)
const { state, error } = s5.storageServicesStatus;
if (state === 'unavailable') throw error; // retryable: try again later, never register now
if (state === 'absent') {
  const { seed, authToken } = await registerThroughBackend();
  // Saves the account and makes it usable at once. Do not call setPortalAuth before it.
  await s5.storePortalCredentials(portalUrl, seed, authToken);
}
// state 'loaded': a saved account is there and logged in. Register nothing.

async function registerThroughBackend() {
  // 1. Generate purpose-specific seed
  const seedBytes = crypto.getRandomValues(new Uint8Array(32));
  const seed = base64UrlEncode(seedBytes);

  // 2. Get public key for this seed
  const pubKey = await s5.getSigningPublicKey(seed);

  // 3. Send pubKey to backend, get challenge
  const { challenge } = await fetch('/api/s5/register-start', {
    method: 'POST',
    body: JSON.stringify({ pubKey })
  }).then(r => r.json());

  // 4. Build and sign the challenge message
  const challengeBytes = base64UrlDecode(challenge);
  const portalHostHash = await blake3(new TextEncoder().encode('s5.example.com'));
  const message = new Uint8Array([
    CHALLENGE_TYPE_REGISTER,
    ...challengeBytes,
    ...portalHostHash
  ]);
  const signature = await s5.sign(message, seed);

  // 5. Send signature to backend, get authToken
  const { authToken } = await fetch('/api/s5/register-complete', {
    method: 'POST',
    body: JSON.stringify({
      pubKey,
      response: base64UrlEncode(message),
      signature  // Already base64url encoded!
    })
  }).then(r => r.json());

  return { seed, authToken };
}
```

- Run this once after each `recoverIdentityFromSeedPhrase`. The state stays `absent` until the account record is read
  again, even after `storePortalCredentials` has saved the account.
- `loaded` says that the user has a saved account, not for which portal. The example is for apps that use one portal.

```typescript
// === BACKEND (has master token) ===
app.post('/api/s5/register-start', async (req, res) => {
  const { pubKey } = req.body;

  // Get challenge from portal using master token
  const response = await fetch(
    `https://s5.example.com/s5/account/register?pubKey=${pubKey}`,
    { headers: { Authorization: `Bearer ${MASTER_TOKEN}` } }
  );
  const { challenge } = await response.json();

  res.json({ challenge });
});

app.post('/api/s5/register-complete', async (req, res) => {
  const { pubKey, response, signature } = req.body;

  // Complete registration with portal using master token
  const result = await fetch('https://s5.example.com/s5/account/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${MASTER_TOKEN}`
    },
    body: JSON.stringify({ pubKey, response, signature })
  });

  const authToken = result.headers.get('set-cookie')?.match(/s5-auth-token=([^;]+)/)?.[1];
  res.json({ authToken });
});
```

## Public Download API

The Public Download API enables downloading content by CID (Content Identifier) from S5 portals. This allows users to share content publicly - one user uploads and shares a CID, another user downloads by that CID.

### downloadByCID(cid)

Download content by its CID from S5 portals.

```typescript
async downloadByCID(cid: string | Uint8Array): Promise<Uint8Array>
```

#### Parameters

- **cid** (string | Uint8Array): The CID to download
  - String formats accepted:
    - 53-character base32 (raw hash): `"baaaa..."`
    - 59+ character base32 (BlobIdentifier): `"uJh9d..."`
  - Uint8Array: 32-byte raw BLAKE3 hash

#### Returns

- `Uint8Array` - The downloaded content

#### Throws

- `Error` if no identity/portals configured
- `Error` if CID format is invalid
- `Error` if all portals fail to serve the content
- `Error` if downloaded content hash doesn't match CID (integrity failure)

#### Features

- **Portal Fallback**: Tries each configured portal until one succeeds
- **Hash Verification**: Verifies downloaded data matches CID using BLAKE3
- **Format Detection**: Automatically detects CID format (raw hash vs BlobIdentifier)

#### Example

```typescript
import { S5, FS5Advanced, formatCID } from '@julesl23/s5js';

// User A: Upload and share content
const s5a = await S5.create({ initialPeers: [...] });
await s5a.recoverIdentityFromSeedPhrase(seedPhrase);
await s5a.registerOnNewPortal('https://s5.ninja');

// Store a file
await s5a.fs.put('home/public/photo.jpg', imageData);

// Get the CID to share
const advanced = new FS5Advanced(s5a.fs);
const cid = await advanced.pathToCID('home/public/photo.jpg');
const cidString = formatCID(cid);
console.log('Share this CID:', cidString);
// "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"

// User B: Download by CID
const s5b = await S5.create({ initialPeers: [...] });
await s5b.recoverIdentityFromSeedPhrase(seedPhrase);
await s5b.registerOnNewPortal('https://s5.ninja');

const data = await s5b.downloadByCID(cidString);
console.log('Downloaded', data.length, 'bytes');
```

#### Error Handling

```typescript
try {
  const data = await s5.downloadByCID(cidString);
} catch (error) {
  if (error.message.includes('No identity configured')) {
    // Need to call recoverIdentityFromSeedPhrase() first
  } else if (error.message.includes('No portals configured')) {
    // Need to call registerOnNewPortal() first
  } else if (error.message.includes('Invalid CID')) {
    // CID format is wrong
  } else if (error.message.includes('Hash verification failed')) {
    // Downloaded data was corrupted or tampered
  } else if (error.message.includes('Failed to download CID from all portals')) {
    // Content not available on any portal
  }
}
```

### CID Format Utilities

**Important:** S5 portals require BlobIdentifier CIDs (which include file size) for download endpoints. The `downloadByCID()` method handles both CID formats - it passes BlobIdentifier CIDs through unchanged and converts raw hash CIDs to base32 format.

Additional utilities are available for working with CID formats:

```typescript
import { detectCIDFormat, cidStringToHash, cidToDownloadFormat } from '@julesl23/s5js';

// Detect CID format
const format = detectCIDFormat(cidString);
console.log(format); // 'raw' or 'blob'

// Extract raw 32-byte hash from any CID format
const hash = cidStringToHash(cidString);
console.log(hash); // Uint8Array(32)

// Convert CID to download-compatible format
// - BlobIdentifier CIDs pass through unchanged (portal requires this format)
// - Uint8Array inputs are converted to base32 string
const downloadCID = cidToDownloadFormat(blobIdentifierCID);
console.log(downloadCID); // Same BlobIdentifier CID (unchanged)
```

**CID Formats Explained:**

| Format | Example Prefix | Length | Contains | Use Case |
|--------|---------------|--------|----------|----------|
| Raw Hash | `b...` | 53 chars | BLAKE3 hash only | Verification, deduplication |
| BlobIdentifier | `blob...` or `u...` | 59+ chars | Hash + file size | Portal downloads, sharing |

Both formats are accepted by `downloadByCID()`. For portal downloads, use `pathToBlobCID()` which returns BlobIdentifier format with size metadata.

### Mobile App Example

Complete example for handling connection in a mobile web app:

```typescript
import { S5, ConnectionStatus } from '@julesl23/s5js';

class S5ConnectionManager {
  private s5: S5;
  private unsubscribe?: () => void;

  async initialize() {
    this.s5 = await S5.create({
      initialPeers: [
        'wss://z2Das8aEF7oNoxkcrfvzerZ1iBPWfm6D7gy3hVE4ALGSpVB@node.sfive.net/s5/p2p'
      ]
    });

    // Monitor connection
    this.unsubscribe = this.s5.onConnectionChange((status) => {
      this.handleStatusChange(status);
    });

    // Handle app lifecycle
    document.addEventListener('visibilitychange', () => {
      this.handleVisibilityChange();
    });
  }

  private handleStatusChange(status: ConnectionStatus) {
    switch (status) {
      case 'connected':
        this.showOnline();
        break;
      case 'connecting':
        this.showConnecting();
        break;
      case 'disconnected':
        this.showOffline();
        break;
    }
  }

  private async handleVisibilityChange() {
    if (document.visibilityState === 'visible') {
      // App came to foreground - check connection
      if (this.s5.getConnectionStatus() === 'disconnected') {
        try {
          await this.s5.reconnect();
        } catch (error) {
          this.showReconnectionFailed();
        }
      }
    }
  }

  private showOnline() { /* Update UI */ }
  private showConnecting() { /* Update UI */ }
  private showOffline() { /* Update UI */ }
  private showReconnectionFailed() { /* Update UI */ }

  destroy() {
    this.unsubscribe?.();
  }
}
```

## Core API Methods

### get(path, options?)

Retrieve data from a file at the specified path.

```typescript
async get(path: string, options?: GetOptions): Promise<any | undefined>
```

#### Parameters

- **path** (string): The file path (e.g., "home/documents/file.txt")
- **options** (GetOptions, optional): Configuration options
  - `defaultMediaType` (string): Default media type for content interpretation
  - `fresh` (boolean): Bypass the 30 s directory cache for **every** directory on the path
    (beta.56). Use it when another tab or device may have just changed the tree and the
    answer must be certain — see [Fresh reads](#fresh-reads-beta56).

#### Returns

- The decoded file data (string, object, or Uint8Array)
- `undefined` if the file doesn't exist

#### Throws

- `Directory "…" does not exist` — a directory on the path is not linked by its parent
  (with `fresh: true`, a certain absence)
- `S5DirectoryLoadError` (`retryable: true`) — a directory on the path exists but cannot be
  loaded right now; see [Unavailable Directories](#unavailable-directories--s5directoryloaderror)
- `S5FileKeyLostError` (beta.58) — an encrypted file whose key an earlier release dropped; see
  [Folders damaged by earlier releases](#folders-damaged-by-earlier-releases)
- `S5FolderFormatError` (beta.58) — a folder on the path is stored in a form this version does not know

#### Data Decoding

The method automatically detects and decodes data:

1. Attempts CBOR decoding first (for objects)
2. Falls back to JSON parsing
3. Then attempts UTF-8 text decoding
4. Returns raw Uint8Array if all decoding fails

#### Example

```typescript
// Get text file
const content = await s5.fs.get("home/readme.txt");
console.log(content); // "Hello, world!"

// Get JSON/CBOR data
const data = await s5.fs.get("home/config.json");
console.log(data); // { version: "1.0", settings: {...} }

// Get binary data
const image = await s5.fs.get("home/photo.jpg");
console.log(image); // Uint8Array[...]
```

### put(path, data, options?)

Store data at the specified path, creating intermediate directories as needed.

```typescript
async put(path: string, data: any, options?: PutOptions): Promise<void>
```

#### Parameters

- **path** (string): The file path where data will be stored
- **data** (any): The data to store (string, object, or Uint8Array)
- **options** (PutOptions, optional): Configuration options
  - `mediaType` (string): MIME type for the file
  - `timestamp` (number): Custom timestamp (milliseconds since epoch)
  - `encryption` (object): see [Encryption](#encryption)

Throws `S5InvalidPathError` if the file or a folder that would have to be created is called `.` or `..`,
or has a name that changes when it is stored (beta.58); see [Path Resolution](#path-resolution).

#### Automatic Encoding

- Objects are encoded as CBOR
- Strings are encoded as UTF-8
- Uint8Array stored as-is
- Media type auto-detected from file extension if not provided

#### Example

```typescript
// Store text
await s5.fs.put("home/notes.txt", "My notes here");

// Store JSON data (encoded as CBOR)
await s5.fs.put("home/data.json", {
  name: "Test",
  values: [1, 2, 3],
});

// Store with custom media type
await s5.fs.put("home/styles.css", cssContent, {
  mediaType: "text/css",
});

// Store with custom timestamp
await s5.fs.put("home/backup.txt", "content", {
  timestamp: Date.now() - 86400000, // 1 day ago
});
```

### getMetadata(path, options?)

Retrieve metadata about a file or directory without downloading the content.

```typescript
async getMetadata(path: string, options?: { fresh?: boolean }): Promise<Record<string, any> | undefined>
```

#### Parameters

- **path** (string): The file or directory path
- **options.fresh** (boolean, optional): bypass the directory cache for every directory read (beta.56)

#### Returns

- Metadata object for the file/directory
- `undefined` if the path doesn't exist

#### File Metadata

```typescript
{
  type: "file",
  name: "example.txt",
  size: 1234,              // Size in bytes
  mediaType: "text/plain",
  timestamp: 1705432100000 // Milliseconds since epoch
  // Note: Content hashes (CIDs) are not exposed in the path-based API
  // Files are identified by their paths, abstracting away content addressing
}
```

#### Directory Metadata

```typescript
{
  type: "directory",
  name: "documents",
  fileCount: 10,       // Number of files
  directoryCount: 3,   // Number of subdirectories
  sharding: undefined, // Set for a large folder (1,000 entries and more)
  // Only for a large folder in which beta.57 or earlier may have lost saves (beta.58):
  // savesMayBeLost: true
}
```

`detailsLost: true` on a file or folder means that an earlier release dropped its details; see
[Folders damaged by earlier releases](#folders-damaged-by-earlier-releases).

#### Example

```typescript
const fileMeta = await s5.fs.getMetadata("home/document.pdf");
if (fileMeta) {
  console.log(`Size: ${fileMeta.size} bytes`);
  console.log(`Type: ${fileMeta.mediaType}`);
}

const dirMeta = await s5.fs.getMetadata("home/photos");
if (dirMeta) {
  console.log(`Contains ${dirMeta.fileCount} files`);
}
```

### delete(path)

Delete a file or empty directory.

```typescript
async delete(path: string): Promise<boolean>
```

#### Parameters

- **path** (string): The file or directory path to delete

#### Returns

- `true` if this call removed it
- `false` if the path doesn't exist, if the directory is not empty, or if somebody else removed it first
  (since beta.58 also when this shows only at the second attempt; before, `true` was possible although
  nothing had been removed)

#### Notes

- Only empty directories can be deleted
- Root directories ("home", "archive") cannot be deleted
- Parent directory must exist

#### Example

```typescript
// Delete a file
const deleted = await s5.fs.delete("home/temp.txt");
console.log(deleted ? "Deleted" : "Not found");

// Delete an empty directory
await s5.fs.delete("home/old-folder");

// Returns false for non-existent paths
const result = await s5.fs.delete("home/ghost.txt"); // false
```

### list(path, options?)

List contents of a directory with optional cursor-based pagination.

```typescript
async *list(path: string, options?: ListOptions): AsyncIterableIterator<ListResult>
```

#### Parameters

- **path** (string): The directory path
- **options** (ListOptions, optional): Configuration options
  - `limit` (number): Maximum items to return
  - `cursor` (string): Resume from a previous position
  - `fresh` (boolean): Bypass the directory cache for every directory read (beta.56)

#### Yields

```typescript
interface ListResult {
  name: string;
  type: "file" | "directory";
  size?: number;         // File size in bytes (for files)
  mediaType?: string;    // MIME type (for files)
  timestamp?: number;    // Milliseconds since epoch
  cursor?: string;       // Pagination cursor
  detailsLost?: boolean; // An earlier release dropped this entry's details; mediaType is a guess (beta.58)
}
```

The order is fixed but has no meaning, and it differs between small and large folders.

#### Example

```typescript
// List all items
for await (const item of s5.fs.list("home")) {
  console.log(`${item.type}: ${item.name}`);
}

// List with limit
for await (const item of s5.fs.list("home", { limit: 10 })) {
  console.log(item.name);
}

// Pagination example
const firstPage = [];
let lastCursor;

for await (const item of s5.fs.list("home/docs", { limit: 20 })) {
  firstPage.push(item);
  lastCursor = item.cursor;
}

// Get next page
for await (const item of s5.fs.list("home/docs", {
  cursor: lastCursor,
  limit: 20,
})) {
  console.log(item.name);
}
```

## Encryption

Enhanced S5.js provides built-in encryption support using **XChaCha20-Poly1305**, an authenticated encryption algorithm that ensures both confidentiality and integrity of your data.

### Overview

- **Algorithm**: XChaCha20-Poly1305 (AEAD cipher)
- **Key Size**: 256-bit (32 bytes)
- **Chunk Size**: 256 KiB chunks for large files
- **Automatic**: Encryption/decryption is transparent once configured
- **Secure**: Each chunk gets a unique nonce for maximum security

### Basic Usage

Encrypt data by adding the `encryption` option to `put()`:

```typescript
// Auto-generate encryption key
await s5.fs.put("home/secrets/credentials.json", sensitiveData, {
  encryption: {
    algorithm: "xchacha20-poly1305",
  },
});

// Retrieve and decrypt automatically
const data = await s5.fs.get("home/secrets/credentials.json");
console.log(data); // Original decrypted data
```

### User-Provided Encryption Keys

If your app must keep its own copy of the key, it can provide the key. **A key must be used only once: a new one for
every file and every save**, never one derived from a password or an account. See
[Encryption Key Storage](#encryption-key-storage).

```typescript
// 32 random bytes, new for every file and every save
const encryptionKey = s5.api.crypto.generateSecureRandomBytes(32);

// Store with custom key
await s5.fs.put("home/vault/secret.txt", "Top secret message", {
  encryption: {
    algorithm: "xchacha20-poly1305",
    key: encryptionKey,
  },
});

// Retrieve - decryption is automatic if you have access
const secret = await s5.fs.get("home/vault/secret.txt");
```

### Encryption Examples

#### Encrypting Sensitive Configuration

```typescript
const apiConfig = {
  apiKey: "sk_live_abc123xyz789",
  secretKey: "whsec_def456uvw012",
  databaseUrl: "postgresql://user:pass@host/db",
};

// Store encrypted configuration
await s5.fs.put("home/config/api-keys.json", apiConfig, {
  encryption: {
    algorithm: "xchacha20-poly1305",
  },
});

// Later: retrieve and use
const config = await s5.fs.get("home/config/api-keys.json");
console.log(config.apiKey); // Decrypted value
```

#### Encrypting Personal Documents

```typescript
const documents = [
  { path: "home/personal/passport.pdf", data: passportScan },
  { path: "home/personal/ssn.txt", data: "123-45-6789" },
  { path: "home/personal/bank-info.json", data: bankDetails },
];

// Encrypt all personal documents
for (const doc of documents) {
  await s5.fs.put(doc.path, doc.data, {
    encryption: {
      algorithm: "xchacha20-poly1305",
    },
  });
}

// List directory - filenames visible, contents encrypted
for await (const item of s5.fs.list("home/personal")) {
  console.log(item.name); // File names are visible
  const content = await s5.fs.get(`home/personal/${item.name}`);
  // Content is automatically decrypted
}
```

#### Encrypting Binary Data

```typescript
// Encrypt image files
const imageData = await fetch("/path/to/photo.jpg").then((r) =>
  r.arrayBuffer()
);

await s5.fs.put("home/photos/private/vacation.jpg", new Uint8Array(imageData), {
  mediaType: "image/jpeg",
  encryption: {
    algorithm: "xchacha20-poly1305",
  },
});

// Retrieve encrypted image
const decryptedImage = await s5.fs.get("home/photos/private/vacation.jpg");
// decryptedImage is a Uint8Array of the original image
```

#### Large File Encryption

```typescript
// Large files are automatically chunked during encryption
const largeFile = new Uint8Array(10 * 1024 * 1024); // 10 MB
// ... fill with data ...

await s5.fs.put("home/backups/database.sql", largeFile, {
  mediaType: "application/sql",
  encryption: {
    algorithm: "xchacha20-poly1305",
  },
});

// Retrieval automatically handles chunked decryption
const restored = await s5.fs.get("home/backups/database.sql");
console.log(`Restored ${restored.length} bytes`);
```

### How Encryption Works

1. **Encryption Process** (`put()` with encryption):

   - Data is split into 256 KiB chunks
   - Each chunk is encrypted with XChaCha20-Poly1305
   - The chunks of a file are numbered (nonces 0, 1, 2...). The numbers start again with every file, so a key must
     be used for one file and one save only. Keys made by the library always are
   - Encrypted blob is uploaded to S5 network
   - Encryption metadata (key, algorithm) stored in directory entry

2. **Decryption Process** (`get()` on encrypted file):
   - Encryption metadata retrieved from directory entry
   - Encrypted blob downloaded from S5 network
   - Each chunk is decrypted with the stored key
   - Chunks are reassembled into original data
   - Data is returned to caller

### Security Considerations

#### Encryption Key Storage

**Important**: The encryption key is stored in the directory metadata. This means:

- ✅ **Convenience**: No separate key management needed
- ✅ **Automatic**: Decryption works transparently with directory access
- ⚠️ **Access Control**: Anyone with directory read access can decrypt files
- ⚠️ **Key Exposure**: Keys are visible to anyone who can read the directory

- ⚠️ **Folders are not encrypted** (only the root is): whoever has a folder's address, or its stored content, as a
  portal does, finds the keys of its files there

**A key of your own (`encryption.key`) is stored in the folder as well.** It gives no more protection; it only lets
your app keep a second copy of the key.

> ⚠️ **Never use a key of your own twice: not for two files, and not for two saves of one file.** Whoever has both
> stored contents and knows one of them can work out the other, without the key. So do not pass a key derived from a
> password or an account. Leave `key` out, and the library makes a new one for every save. This applies to every
> release. If your app has used one key for several files, save each of them again without `key`; the old contents
> can stay on the portal.

**If a portal must not be able to read a file**, encrypt it in your app before `put`, and keep that key out of S5.

#### Best Practices

1. **Leave `key` out** unless your app must keep its own copy of the key
2. **With your own key**: 32 random bytes, new for every file and every save
3. **Never commit encryption keys** to source control
4. **Consider the threat model**: Encryption protects the content for as long as its folder is not known, not against someone who can read the folder

#### What Encryption Protects

- ✅ **Content confidentiality**: File contents cannot be read without the key
- ✅ **Content integrity**: Modifications are detected (authenticated encryption)
- ✅ **Network privacy**: Data is encrypted in transit and at rest
- ❌ **File names**: Directory entry names are NOT encrypted
- ❌ **Metadata**: File sizes, timestamps, counts remain visible
- ❌ **Access patterns**: Who accesses which files can still be observed

### Encryption Metadata

Encrypted files store metadata in the FileRef's `extra` field:

```typescript
// Example FileRef for encrypted file
{
  hash: Uint8Array,        // Encrypted blob hash
  size: 12345,             // Original plaintext size
  media_type: "text/plain",
  timestamp: 1705432100,
  extra: Map([
    ['encryption', {
      algorithm: 'xchacha20-poly1305',
      key: [123, 45, 67, ...],  // 32-byte encryption key
      plaintextHash: [...]       // Original plaintext hash
    }]
  ])
}
```

You can check if a file is encrypted via metadata:

```typescript
const metadata = await s5.fs.getMetadata("home/secrets/file.txt");
if (metadata.custom?.encryption) {
  console.log("File is encrypted");
  console.log("Algorithm:", metadata.custom.encryption.algorithm);
}
```

### Performance Impact

Encryption has minimal performance impact:

- **Encryption overhead**: ~1-2% for XChaCha20-Poly1305 (very fast)
- **Chunk processing**: Parallel chunk encryption for large files
- **Memory usage**: Chunks processed incrementally (constant memory)
- **Network**: Same upload/download sizes (minimal encryption expansion)

**Benchmarks** (approximate):

- Small files (<1 MB): Negligible overhead (~5-10ms)
- Large files (>10 MB): ~1-2% slower than unencrypted
- Very large files (>100 MB): Chunked processing maintains performance

### Limitations

- **Algorithm**: Currently only XChaCha20-Poly1305 is supported
- **Key Storage**: Keys are stored in directory metadata (see Security Considerations)
- **Migration**: Cannot change encryption key for existing files (must re-upload)
- **Partial Decryption**: Must decrypt entire file (no partial chunk reads)
- **Compression**: No automatic compression before encryption (plan ahead)

## Types and Interfaces

### PutOptions

```typescript
interface PutOptions {
  mediaType?: string; // MIME type (e.g., "text/plain", "image/jpeg")
  timestamp?: number; // Custom timestamp (milliseconds since epoch)
  encryption?: {
    // Encryption configuration
    algorithm: "xchacha20-poly1305"; // Currently only supported algorithm
    key?: Uint8Array; // Optional 32-byte encryption key (auto-generated if omitted)
  };
}
```

### GetOptions

```typescript
interface GetOptions {
  defaultMediaType?: string; // Default media type for content interpretation
  fresh?: boolean; // Bypass the directory cache on every directory read (beta.56)
}
```

### ListOptions

```typescript
interface ListOptions {
  limit?: number; // Maximum items to return
  cursor?: string; // Pagination cursor from previous result
  fresh?: boolean; // Bypass the directory cache on every directory read (beta.56)
}
```

### ListResult

```typescript
interface ListResult {
  name: string;
  type: "file" | "directory";
  size?: number;         // File size in bytes (for files)
  mediaType?: string;    // MIME type (for files)
  timestamp?: number;    // Milliseconds since epoch
  cursor?: string;       // Opaque cursor for pagination
  detailsLost?: boolean; // See "Folders damaged by earlier releases" (beta.58)
}
```

## Path Resolution

- Paths use forward slashes (`/`) as separators
- Leading slash is optional: `"home/file.txt"` equals `"/home/file.txt"`
- Empty path (`""`) refers to the root directory
- Paths are case-sensitive
- UTF-8 characters are supported in file and directory names
- **`.` and `..` are ordinary names, not directions** (beta.58). Nothing new can be created under them
  (`S5InvalidPathError`). Until beta.57 `home/..` reached the root directory. Something that is already
  stored under such a name can still be read and deleted
- **Names that change when they are stored are refused for everything new** (`S5InvalidPathError`, beta.58): names
  with half an emoji in them, as `"Holiday photos 😀".slice(0, 16)` leaves it, and names longer than 64 bytes that
  begin with the invisible character U+FEFF. Cut texts with `Array.from(title).slice(0, 16).join("")`
- What earlier releases have stored under such a name can be read, replaced and deleted by exactly that name. Some
  saves turned half an emoji into `���` or `�`; reading still finds the file by the name the app gave it. To replace
  or delete it then, use the name `list()` gives: another file may look the same (`S5InvalidPathError`)
- A **folder** whose name was changed that way can be read, but saving below the changed name is refused
  (`Missing write access …`, beta.58): its address follows from the name it was created with. That name still works;
  or copy the folder to a new one
- Avoid trailing slashes except for clarity

## Cursor-Based Pagination

The `list()` method supports efficient pagination through large directories using cursors.

### How Cursors Work

- Each item in a listing includes a `cursor` field
- The cursor encodes the position of that item deterministically
- To get the next page, pass the last item's cursor to the next `list()` call
- Cursors are stable - the same position produces the same cursor
- Cursors are opaque base64url-encoded strings - don't parse or modify them
- Invalid cursors will throw an "Invalid cursor" error

### Pagination Example

```typescript
async function listAllItems(path: string, pageSize: number = 100) {
  const allItems = [];
  let cursor: string | undefined;

  while (true) {
    let hasItems = false;

    for await (const item of s5.fs.list(path, { cursor, limit: pageSize })) {
      allItems.push(item);
      cursor = item.cursor;
      hasItems = true;
    }

    if (!hasItems) break;
  }

  return allItems;
}
```

### Cursor Stability

- Adding and deleting items between two pages does not invalidate a cursor, not even deleting the item it
  belongs to
- If the folder reaches 1,000 entries between two pages, the listing starts again: entries may repeat, none
  is left out (beta.58)
- Cursors encode position, type, and name for stability

## Error Handling

All methods handle errors gracefully:

### Common Errors

```typescript
try {
  await s5.fs.put("invalid/path", "content");
} catch (error) {
  if (error.message.includes("does not exist")) {
    // Parent directory doesn't exist
  }
}

try {
  await s5.fs.delete("home"); // Cannot delete root
} catch (error) {
  console.error("Cannot delete root directory");
}
```

### Unavailable Directories — `S5DirectoryLoadError`

A directory that **cannot be loaded right now** is reported differently from one that is
**genuinely absent**:

| Situation | Behaviour |
| --- | --- |
| The parent does not link it — the directory does not exist | `Directory "…" does not exist` (reading a *file* the parent does not hold → `undefined`). With `fresh: true` this is a **certain** absence. |
| Registry entry exists, but the blob fails to download | `S5DirectoryLoadError`, `retryable: true`, `reason: 'blob-unavailable'` |
| No local registry entry, and **no connected peer** could be asked or has answered (the latter since beta.61) | `S5DirectoryLoadError`, `retryable: true`, `reason: 'registry-unavailable'` (beta.56) |
| The parent **links** it, but its registry entry cannot be found | `S5DirectoryLoadError`, `retryable: true`, `reason: 'entry-unavailable'` (beta.56 — was `undefined` / empty) |
| Every portal answers that it does not store the blob | `S5DirectoryLoadError`, `retryable: false`, `reason: 'blob-not-found'` (beta.57) |
| A part of a **large** folder's list of entries fails to download | The same two errors, with the folder's path. Saves to that folder fail too and write nothing (beta.58) |
| The address of a subfolder was dropped by an earlier release (public readers only) | `S5DirectoryLoadError`, `retryable: false`, `reason: 'link-lost'` (beta.58); works again after the owner's next save in the folder above it |
| The folder is stored in a form this version does not know | `S5FolderFormatError` (`code: 'S5_FOLDER_FORMAT'`, `retryable: false`): update the app (beta.58) |
| Structurally incomplete (e.g. a root with neither `home` nor `archive`) | `S5DirectoryLoadError`, `retryable: false` |

Never treat a `retryable` error as "empty". Doing so is what silently orphaned user
subtrees before beta.50: an empty directory republished at a valid next revision
disconnects everything below it. None of the retryable errors uses the wording
`does not exist` or `Path not found`, so code that treats those as absence stays correct.

**Behaviour change (beta.56).** A directory reached through its parent's link was always
published before it was linked, so a missing registry entry for it can only mean
"unavailable", never "absent". Reads (`get`, `list`, `getMetadata`, `pathToCID`) and writes
now throw `reason: 'entry-unavailable'` where they used to return `undefined`, yield nothing,
or — on a write — rebuild the directory empty at revision 1 over its real contents.

**Behaviour change (beta.56).** With **no connected peer**, a registry read that has no local
entry is not an answer: it throws `reason: 'registry-unavailable'`. Keys this origin already
knows (any entry in the local/shared IndexedDB registry) are still returned, so reads and
writes of existing directories keep working offline; **creating a new directory** while
disconnected is refused (retryable) — it could not verify that nothing already lives there.
Cross-identity public reads (`readFromPublicDirectory`, `getPublicDirectoryKeyFrom`) keep
returning `undefined` in that case. The registry-level error is also exported:
`S5RegistryUnavailableError` / `isS5RegistryUnavailableError()` (`code:
'S5_REGISTRY_UNAVAILABLE'`), raised by `registryGet(pk, { requireAnswer: true })`.

```typescript
import { isS5DirectoryLoadError } from "@julesl23/s5js";

try {
  const data = await s5.fs.get("home/notes/today.md");
} catch (error) {
  if (isS5DirectoryLoadError(error) && error.retryable) {
    // Transient: retry with backoff. NOT an empty directory.
    console.warn(`${error.path} is temporarily unavailable`);
  }
}
```

The error names the directory that failed — `error.path` (`""` for the filesystem root)
and `error.publicKey` (its hex registry key) — which is the *directory* that could not be
loaded, not the path you originally asked for. Use `isS5DirectoryLoadError()` rather than
`instanceof`; it works across bundler boundaries. `repairDirectory` only acts on
`reason: 'blob-unavailable'` and `'blob-not-found'`.

**Behaviour change (beta.58).** `error.path` is the real path. Until beta.57 spaces, umlauts and characters
such as `?` came percent-encoded or cut off, and `repairDirectory(error.path)` then repaired nothing. Remove
your own decoding if you have any.

### Fresh reads (beta.56)

Each `FS5` instance caches directory metadata for 30 s. Tabs of one origin share the
registry but not that cache, so a default read can be up to 30 s behind another tab. Pass
`{ fresh: true }` to `get`, `list`, `getMetadata` or `FS5Advanced.pathToCID` when the answer
must be current: every directory on the path is re-read from the registry (an unchanged
directory is not re-downloaded — its blob is content-addressed and cached in memory), and a
fresh read that finds a newer directory evicts the stale cached copy, so later default reads
never see an older state.

Writes always resolve their path fresh: `put`, `delete`, `createDirectory`, `createFile`,
`BatchOperations`' existence and emptiness checks, and `repairDirectory`'s checks never
decide from a cached directory. `delete()` of something under a missing directory now
returns `false` **without writing** (it used to create the missing parents), and a directory
delete judges emptiness fresh — and treats a sharded directory as non-empty.

### Portal load protection (beta.57)

Every portal request is load-aware. A busy portal (`429`/`503`, or two network failures in a row — in a browser an
overloaded portal's `503` usually arrives as a CORS-masked network error) is **not retried in the same call** and enters
a **cool-down** (its `Retry-After`, else 2 s doubling to 60 s, reset by a success; uploads refused together count once) during which no request is sent to
it for that operation (a `429` blocks the whole host). Transient failures are retried once after a jittered back-off;
rejected requests (other 4xx) are not retried. Uploads that run at the same time and fail together count as one failure, and each is tried
again (beta.64). Tune with `S5.create({ portalRetry })`.

Typed errors (all have `code`, `retryable`, a guard, and messages without "not found" / "does not exist"):

| Error | `code` | When |
| --- | --- | --- |
| `S5PortalError` | `S5_PORTAL_ERROR` | an upload / login / register failed: `reason` `busy` \| `transient` \| `rejected` \| `integrity`, `status`, `portal`, `retryAfterMs`, `attempts` (since beta.64 with the network error's code in `cause`, e.g. `ECONNRESET`, where an upload got no HTTP answer), `responseText` (data, never in the message). Upload messages start `Failed to upload blob`; login/register messages start `HTTP <status>:`. |
| `S5BlobUnavailableError` | `S5_BLOB_UNAVAILABLE` | no source delivered a blob (retryable; `attempts`, `retryAfterMs`, `cid`, `cached`) |
| `S5BlobNotFoundError` | `S5_BLOB_NOT_FOUND` | every portal asked answered its authoritative "not stored here" (`404` + `X-S5-Blob-Status: not-found`) — not retryable; per portal and not cached by it (the blob appears if uploaded later) |
| `S5StorageServicesUnavailableError` | `S5_STORAGE_SERVICES_UNAVAILABLE` | the portal-account record cannot be read; account writes are refused |
| `S5AbortError` | `S5_ABORTED` | the caller's `AbortSignal` fired: `name: 'AbortError'`, `cause` = the signal's reason; reads `retryable: true`, writes `outcome: 'unknown'` |

Through FS5, blob failures surface as `S5DirectoryLoadError` with `reason: 'blob-unavailable'` (retryable) or
**`'blob-not-found'`** (the one non-retryable reason: a dangling entry — `repairDirectory` acts on it), carrying `cid`,
`attempts` and `retryAfterMs`. Walkers and batch operations surface a dangling directory instead of skipping it.

**Missed blobs are remembered** per hash (in memory): 120 s when every portal said "not stored", 30 s otherwise, until the
cool-down ends when the portal was busy — a repeated read sends no request (`S5.create({ blobMissCache })` to tune).
Your own upload of the hash clears it.

#### Slow sources (beta.64)

S5.js asks the addresses that peers name for a file, and the portals. If an address has not begun to answer after 3 seconds, the request goes on, and the
next source is asked as well; when there is no other address, that is the portal. A late address is used if its content is complete before the portal begins to
answer; once a source that answers in time has begun, the late ones are ended; if it fails, they are asked again. The portal is also asked if no address is known after 3 seconds. A file that nobody delivers can therefore take longer to fail: 10 seconds with an
address that never answers and a busy portal, where it was 4 seconds before, and a few seconds more if a source begins and breaks off. Pieces of [large files](#large-encrypted-files-beta59) are read as before.

#### Small files are kept (beta.64)

A file's content never changes under its hash, so S5.js keeps what it has downloaded and does not ask for it again: in memory up to 256 KB each and 16 MB in
all, and in the browser's storage up to 32 KB each, in 4,096 places (at most 128 MB, in practice a few MB). That applies to every small file and folder that is
read through S5.js. Whether a path points to a newer file is still asked each time.

- They are kept as they were stored: what you encrypted stays encrypted, and what was stored readable is readable on the device too. `await s5.signOut()` removes them; another tab that is still
  signed in can write new ones.
- A file that was deleted at the portal can still be there on a device that has read it.
- `downloadBlobAsBytes(hash, { bypassCache: true })` asks the network; `cache: false` keeps nothing either.

#### The portal-account record and degraded mode

The account record ("storage services") lists your portal accounts. When it **exists but cannot be read** (blob
unavailable, no peer to ask, the portal too busy to log in), the instance starts **degraded** instead of reading
"no accounts":

- `s5.storageServicesStatus` → `{ state: 'unavailable', error }`; `s5.onStorageServicesStatusChange(cb)` fires on entering
  and leaving the state; one console line each way, none per retry.
- **Refused** with `S5StorageServicesUnavailableError` (retryable): `registerOnNewPortal`, `storePortalCredentials`,
  and every upload when no portal is configured — so `fs.put` / `createDirectory` / `delete` / an
  `ensureIdentityInitialized` that must create fail **before any registry write**. A portal set with `setPortalAuth`
  keeps uploading. **Reads are unaffected** (a failed read still throws, never "absent").
- A background reload retries with exponential back-off and jitter, honouring `Retry-After`, at most 5 minutes apart,
  until loaded or `s5.close()`. `await s5.reloadStorageServices()` joins an attempt in flight.
- `S5.create({ storageServices: { strict: true } })` rejects at start-up instead.
- `S5.create({ portalHints: ['https://…'] })` lets the record be read through a portal (unauthenticated) when P2P has no
  location for it yet; the URL given to `registerOnNewPortal` / `storePortalCredentials` is used the same way.
- `await s5.repairStorageServices()` — escape hatch for a record whose blob is genuinely gone: writes an **empty** record
  only when every portal answered "not stored" (`{ repaired: false, reason: 'unconfirmed' }` otherwise, writing nothing).
  Lossy; needs an upload-capable portal (`setPortalAuth`); never automatic.

`registerOnNewPortal` never registers twice: it refuses when the record already holds an account for the host (even if its
login failed this session — `User already has an account on this service!`, now also `code: 'S5_PORTAL_ACCOUNT_EXISTS'`),
and a new account is persisted (encrypted, per identity) as *pending* **before** the register request is sent, so a
retry after a failure or an abort resumes it (login with the same seed) instead of creating another.

#### Cancellation (`AbortSignal`)

`{ signal }` is accepted by `uploadBlob`, `downloadBlobAsBytes`, `downloadByCID`, `S5.create`,
`recoverIdentityFromSeedPhrase`, `registerOnNewPortal`, `storePortalCredentials` and `reloadStorageServices`. It stops the
in-flight request itself; one signal per call — an abort never cancels another caller's shared work. An aborted
`S5.create` / `recoverIdentityFromSeedPhrase` leaves nothing behind (no stored identity, no background work, sockets
closed). The portal keeps working on an abandoned request, so an abort counts toward the portal's back-off. Not yet on
FS5 `get` / `put` / `list`.

`s5.close()` stops background work, closes the peer sockets and refuses further account calls.

### Typed certain absence

`Directory "…" does not exist` and `Path not found: …` keep their wording and carry `code: 'S5_PATH_NOT_FOUND'`;
use `isS5PathNotFoundError(e)` instead of parsing the message. Between the quotation marks is the folder's path. Up to beta.61 it was the folder's address,
**which contains the keys of the user's root folder:** treat logs and error reports of those releases as secret.

### repairDirectory(path)

The escape hatch for a blob that is **genuinely gone** — a storage-backend outage during
which the registry advanced to a revision whose blob never persisted. Such a directory can
otherwise be neither read nor written, and nothing beneath it can even be addressed.

```typescript
const result = await s5.fs.repairDirectory("home/fabstir/operators");
```

Call it **reactively**, with the path from a failure you have actually observed — never
speculatively, and never in a loop over your whole tree.

```typescript
try {
  await s5.fs.put("home/fabstir/operators/summary.json", data);
} catch (error) {
  if (isS5DirectoryLoadError(error) && error.retryable) {
    await retryWithBackoff();                          // 1. retry first
    const r = await s5.fs.repairDirectory(error.path); // 2. only then repair
    if (r.repaired) await s5.fs.put(path, data);       // 3. retry the write
  }
}
```

#### Returns

`RepairResult` — `repaired: false` **always means nothing was written**:

| `reason` | Meaning |
| --- | --- |
| `"loadable"` | Re-checked at repair time and the blob came back. No-op. |
| `"absent"` | No registry entry; nothing to repair. A normal write will create it. |
| `"not-derivable"` | The parent links this name to a key that is not the one derived from the path (an externally-linked directory). Refuses rather than write to the wrong key. |
| `"entries-unavailable"` | A **large** folder whose own blob is there, but not all blobs with its entries (beta.58). It is not rebuilt, because that would give up the entries that are there. If the parts come back, everything works again. |

`{ repaired: true, path, publicKey, previousRevision, newRevision, relinked? }` republishes
the directory at `newRevision`.

#### Safety and loss

- **It re-reads the directory, cache bypassed, before writing anything.** A 404 that was
  genuinely transient and has since cleared returns `reason: "loadable"` and writes
  nothing — so an observed failure can never be turned into a rebuild after the fact.
- **A non-root repair is lossy but not destructive.** The lost blob held the child names,
  so the replacement is empty. The children survive: their keys derive from the parent
  write key plus the name, so re-writing a known path (`put("home/x/y/z")`) **re-links**
  the intact `y` subtree. The tree heals as your app names paths. This is also why there
  is no recursive or bulk repair — there is nothing to enumerate.
- **Root repair (`repairDirectory("")`) is lossless.** Every path is confined to `home/`
  or `archive/`, so both are re-linked in the same write (reported in `relinked`) and the
  children are never written to. A custom directory created via `createDirectory("", name)`
  would lose its root link; its data stays at a derivable key and can be re-linked by name.

`ensureIdentityInitialized({ repair: true })` uses the same primitive for the root, so a
login blocked by a missing root blob recovers in place:

```typescript
try {
  await s5.fs.ensureIdentityInitialized();
} catch (error) {
  if (isS5DirectoryLoadError(error) && error.path === "") {
    await s5.fs.ensureIdentityInitialized({ repair: true });
  }
}
```

### Invalid Cursor Errors

```typescript
try {
  for await (const item of s5.fs.list("home", { cursor: "invalid!" })) {
    // ...
  }
} catch (error) {
  if (error.message.includes("Invalid cursor")) {
    // Handle invalid cursor - start from beginning
    for await (const item of s5.fs.list("home")) {
      // ...
    }
  }
}
```

## Examples

### File Management

```typescript
// Create a project structure
const files = {
  "home/project/README.md": "# My Project\n\nDescription here",
  "home/project/src/index.js": "console.log('Hello');",
  "home/project/package.json": {
    name: "my-project",
    version: "1.0.0",
    main: "src/index.js",
  },
};

// Upload all files
for (const [path, content] of Object.entries(files)) {
  await s5.fs.put(path, content);
}

// Verify structure
async function printTree(path: string, indent = "") {
  for await (const item of s5.fs.list(path)) {
    console.log(
      `${indent}${item.type === "directory" ? "📁" : "📄"} ${item.name}`
    );
    if (item.type === "directory") {
      await printTree(`${path}/${item.name}`, indent + "  ");
    }
  }
}

await printTree("home/project");
```

### Batch Operations with Progress

```typescript
async function uploadDirectory(localPath: string, s5Path: string) {
  const files = await getLocalFiles(localPath); // Your implementation
  let uploaded = 0;

  for (const file of files) {
    const content = await readFile(file.path);
    await s5.fs.put(`${s5Path}/${file.relativePath}`, content, {
      mediaType: file.mimeType,
    });

    uploaded++;
    console.log(`Progress: ${uploaded}/${files.length}`);
  }
}
```

### Clean-up Operations

```typescript
async function cleanupTempFiles(basePath: string) {
  let cleaned = 0;

  for await (const item of s5.fs.list(basePath)) {
    if (item.type === "file" && item.name.endsWith(".tmp")) {
      const deleted = await s5.fs.delete(`${basePath}/${item.name}`);
      if (deleted) cleaned++;
    } else if (item.type === "directory") {
      // Recursively clean subdirectories
      await cleanupTempFiles(`${basePath}/${item.name}`);
    }
  }

  console.log(`Cleaned ${cleaned} temporary files`);
}
```

## Blob Upload Methods

### `s5.fs.uploadBlobWithoutEncryption(blob)`

Uploads a blob without encryption and returns the plaintext hash and size.

```typescript
const blob = new Blob([data]);
const result = await s5.fs.uploadBlobWithoutEncryption(blob);
// result: { hash: Uint8Array, size: number }
// hash: 32-byte BLAKE3 hash (multihash prefix removed)
```

### `s5.fs.uploadBlobEncrypted(blob)`

Uploads a blob with XChaCha20-Poly1305 encryption. The blob is split into 256 KiB chunks, each encrypted individually, then uploaded as a single encrypted blob.

Portals take at most 33,554,432 bytes in one upload, which is 33,552,384 bytes before encryption. For anything that may be
larger, use [`uploadFileEncrypted`](#large-encrypted-files-beta59).

```typescript
const blob = new Blob([sensitiveData]);
const result = await s5.fs.uploadBlobEncrypted(blob);
// result: {
//   hash: Uint8Array,             // 32-byte plaintext BLAKE3 hash
//   size: number,                 // original plaintext size
//   encryptionKey: Uint8Array,    // 32-byte encryption key
//   encryptedBlobHash: Uint8Array, // 32-byte BLAKE3 hash of the encrypted blob
//   padding: number               // padding bytes added for size obfuscation
// }
```

The returned components can be used to construct the full `0xae` encrypted CID externally:

```typescript
const encryptedCID = new Uint8Array([
  0xae,                              // CID type: encrypted static
  0xa6,                              // encryption algorithm: XChaCha20-Poly1305
  18,                                // chunk size exponent: 2^18 = 256 KiB
  0x1f,                              // hash type prefix
  ...result.encryptedBlobHash,       // 32 bytes
  ...result.encryptionKey,           // 32 bytes
  ...encodeLittleEndian(result.padding, 4), // 4 bytes
  ...plaintextCID,                   // plaintext blob reference (built from hash + size)
]);
```

> **Corrected in beta.59:** this example had `0x01` as the algorithm. The value of every S5 program is `0xa6`.
> `openFileEncrypted` reads both; other programs may refuse CIDs built with `0x01`. To correct one, change this byte.

### Large encrypted files (beta.59)

`uploadFileEncrypted` stores a file of any size, for example a film of 90 GB. It is encrypted on the device and sent in
pieces of up to 33 MB, each an ordinary upload; no more than a few pieces are in memory at a time.

```typescript
const file = fileInput.files[0];
const film = await s5.fs.uploadFileEncrypted(file, {
  signal: controller.signal,
  onProgress: (p) => showProgress(p.uploadedBytes / p.totalBytes, p.state),
});
await saveInMyApp(film.cid);         // contains the key: treat it like the film itself
await s5.fs.forgetUpload(file);      // only now
```

| Option | Default | Meaning |
|---|---|---|
| `signal` | | Cancels (`S5AbortError`). What is stored stays remembered |
| `onProgress` | | `state`: `"uploading"`, `"waiting"` (trouble, goes on by itself, `retryInMs`) or `"checking"` (see below) |
| `parallel` | 3 | Pieces at the same time, 1 to 6. Each needs about 65 MB of memory |
| `duration` | | Length of a film in seconds, for transcoders (beta.61): they can plan before they have the whole film. Your app has to find it out, see below. Stored only for files in pieces |
| `resume` | `true` | `false`: forget an unfinished upload of this file and start again with a new key |
| `giveUpAfterMs` | 600000 | Trouble in a row, without any piece getting through, after which the call fails. A pause the portal asks for (at most 10 minutes) is always waited out, with one more try after it |

The result has `cid` (the full encrypted CID, base64url), `fileSize`, `pieces`, and the fields of `uploadBlobEncrypted`
(`hash`, `size`, `encryptionKey`, `encryptedBlobHash`, `padding`). **Those fields describe the stored file the CID names.** For a
film in pieces that is its list of pieces, so `size` is not the size of the film: use `fileSize`.

**Length of a film.** In a browser the `duration` of a `<video>` element gives it, for the formats that browser can play. Leave the option out if it is
not a finite number.

**Trouble.** Lost connections, a busy portal and slow lines are waited out; only what failed is sent again. When requests
take too long, it goes on with one piece at a time, for which a little over 1 Mbit/s is enough. The page has to stay open.

**Going on after a restart.** Call it again with the same file. The user has to choose the file again, browsers do not keep it. The same file is
recognised by name, size and date; what is stored already is then compared with the file (state `"checking"`, no network,
about a second per piece), because a film must not be put together from two versions. If the file has changed, the
upload starts again with a new key. A plain `Blob` has no name and date: its upload cannot go on after a restart.

- **The portal is not asked whether it still has the pieces sent earlier.** If it has lost one, the call succeeds and the film cannot
  be read. `resume: false` sends everything again.
- **An upload stays with the portal it began on,** also if that one is out of service and another is configured. `resume: false`
  starts again, on a portal that works.
- **In Node nothing is remembered after the process has ended,** unless your app provides an IndexedDB that writes to disk
  (`fake-indexeddb` keeps everything in memory).
- **If your app puts its own store in the place of the library's,** also one that only wraps it, the store must have `delete` and
  `putIfNewer` (both optional in `KeyValueStore`). Without them, or if the device cannot save the progress, the upload works but cannot
  go on after a restart. Since beta.60 a warning in the console says so.

**`forgetUpload(file)`** removes what the device remembers: the film's key, sealed for the signed-in user, and a short record per piece. Until
then a finished upload can be repeated without sending the film again, in case your app could not save the CID.
It does not remove anything from the portal, and neither does cancelling.

In Node:

```typescript
import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
const { mtimeMs } = await stat(path);
const file = new File([await openAsBlob(path)], path, { lastModified: mtimeMs }); // read bit by bit, also beyond 2 GB
```

#### `s5.fs.openFileEncrypted(cid, options?)`

Reads files stored by `uploadFileEncrypted` or `uploadBlobEncrypted`, as a stream.

```typescript
const { size, pieces, stream } = await s5.fs.openFileEncrypted(cid, { signal });
await stream.pipeTo(await fileHandle.createWritable());
```

| Option | Default | Meaning |
|---|---|---|
| `signal` | | Stops opening and reading (`S5AbortError`) |
| `parallel` | 3 | Pieces at the same time, 1 to 6 (beta.60). At most this many are in memory, 33 MB each |
| `giveUpAfterMs` | 600000 | As for uploads |

Nothing is loaded before the first read. The first piece is loaded alone, so that reading starts quickly; after that the next ones are
loaded ahead while your app reads. A slow reader does not make it load more. If your app usually reads only the beginning, use
`parallel: 1`: then a piece is loaded only when it is needed. Trouble is waited out as for uploads. On a slow line, or while a
portal is busy, fewer pieces are loaded at the same time. Without an identity (reading only) trouble is not waited out: a piece that
cannot be loaded ends the reading, and your app has to open the file again. Reading from a position in the middle is not possible yet.

#### Errors

Trouble that does not end is reported with the [portal errors](#portal-load-protection-beta57). `S5EncryptedFileError`
(`code: 'S5_ENCRYPTED_FILE'`, `retryable: false`, guard `isS5EncryptedFileError`) has a `reason`:

| `reason` | Meaning |
|---|---|
| `"file-changed"` | The file changed while it was being uploaded, or cannot be read any more. Let the user choose it again |
| `"already-uploading"` | This file is being uploaded by another call right now |
| `"invalid-cid"` | Not the CID of an encrypted file |
| `"unknown-version"` | Stored by a newer version: update the app |
| `"damaged"` | Wrong key, changed bytes, or a list of pieces that cannot be right |

Storage errors of the browser (for example `QuotaExceededError`) end an upload that has pieces stored already; call it
again once there is room. If the storage cannot be read, the call fails before it sends anything, because an unfinished upload may
be remembered there. Reload the page and call it again; `resume: false` does without the storage.

#### What is stored

A file whose encrypted form fits into one upload is stored as one encrypted file, as `uploadBlobEncrypted` does. A larger one
is encrypted as one, cut after every 127 chunks (33,294,320 bytes), and the chunk number that serves as nonce **runs on** through
all pieces. The CID then names a small encrypted file with a key of its own. Decrypted, it is the text `S5.pro/pieces1`, a
newline, and JSON:

```json
{"size":0,"encryptedSize":0,"padding":0,"key":"<64 hex digits>","pieces":[{"hash":"<64 hex digits, BLAKE3>","size":0}]}
```

Since beta.61 there can be a `duration` as well: seconds, as stated by the app that uploaded the film, not checked by anybody.

To read it: load the pieces in this order, check size and hash, join them, decrypt with `key`, and keep the first `size` bytes. Ignore
fields you do not know; refuse other versions. **Programs that do not know this form, every earlier release of S5.js included, get the
list instead of the film.** Update what reads the films before you store large ones.

## Integration with FS5 Class Methods

The path-based API methods work alongside the existing FS5 class methods. Both use the same underlying DirV1 format:

```typescript
await s5.fs.createDirectory("home", "newfolder");
await s5.fs.put("home/newfolder/data.json", { created: Date.now() });
```

**Note**: All methods now use the new CBOR/DirV1 format. There is no compatibility with old S5 data.

## Best Practices

1. **Path Format**: Use forward slashes (`/`) without leading slashes
2. **Error Handling**: Always wrap API calls in try-catch blocks
3. **Pagination**: Use cursors for directories with many items (>100)
4. **Media Types**: Explicitly specify media types for better content handling
5. **Batch Operations**: Group related operations when possible
6. **Directory Creation**: Intermediate directories are created automatically with `put()`
7. **Binary Data**: Use Uint8Array for binary content
8. **Timestamps**: Use milliseconds since epoch for consistency

## Limitations

- Cannot delete non-empty directories
- Cannot store data directly at the root path
- Cursor pagination is forward-only (no backwards navigation)
- Files over 32 MiB cannot be stored with `put()`; use [`uploadFileEncrypted`](#large-encrypted-files-beta59)
- Path segments cannot contain forward slashes
- Root directories ("home", "archive") are immutable

## HAMT (Hash Array Mapped Trie) Support

A folder that reaches 1,000 entries (files and direct subfolders counted together) keeps them in a tree of separate blobs, a HAMT. This happens by itself, and all calls work as before.

> **Large folders lost data in every release up to and including beta.57.** The save that added the 1,000th
> entry dropped the encryption keys, times and media types of all files in the folder, subfolders were
> answered with `does not exist`, and from about 30,000 entries on saves were lost without an error. Fixed in
> beta.58. **Every program that writes must be updated**: one that is not can still damage a folder. See
> [Folders damaged by earlier releases](#folders-damaged-by-earlier-releases) and
> [Old and new versions side by side](#old-and-new-versions-side-by-side).

### How HAMT Works

- **Automatic Activation**: Directories automatically convert to HAMT structure at 1000+ entries
- **Transparent Operation**: All existing API methods work seamlessly with sharded directories
- **Performance**: O(log n) access time for directories with millions of entries
- **Lazy Loading**: HAMT nodes are loaded on-demand for memory efficiency
- **Small saves**: a save sends the parts that changed. In a folder with 30,000 encrypted files that is about
  250 KB (beta.58)
- **Back to small**: a large folder that has lost its last entry becomes an ordinary empty folder, which can be
  deleted
- The root directory is encrypted and therefore never gets a tree

### HAMT Behavior

When a directory reaches the sharding threshold:

1. The directory structure automatically converts to HAMT format
2. Entries are distributed across multiple nodes based on hash values
3. All operations continue to work without code changes
4. Performance remains consistent even with millions of entries

### Working with Large Directories

```typescript
// Adding many files - HAMT activates automatically
for (let i = 0; i < 10000; i++) {
  await s5.fs.put(`home/large-dir/file${i}.txt`, `Content ${i}`);
}

// Listing still works normally with cursor pagination
for await (const item of s5.fs.list("home/large-dir", { limit: 100 })) {
  console.log(item.name); // Efficiently iterates through sharded structure
}

// Direct access remains fast even with millions of entries
const file = await s5.fs.get("home/large-dir/file9999.txt");
console.log(file); // O(log n) lookup time
```

### HAMT Implementation Details

- **Branching Factor**: 32-way branching using 5-bit chunks
- **Hash Function**: xxhash64 for key distribution, the same with and without WebAssembly (beta.58)
- **Node Types**: Internal nodes (pointers) and leaf nodes (at most 100 entries, 1,000 before beta.58)
- **Serialization**: CBOR, in a form of this library. The Rust implementation (s5-rs) has no HAMT and cannot read these folders
- **Memory Efficient**: Nodes loaded only when accessed

#### Stored form (since beta.58)

For anyone who reads these blobs with other software. All maps are CBOR maps; `b9 00 03` is a map of length 3
written with a two-byte length, as `sharding`, `config` and `root` are in the folder blob.

- **Folder blob**: `5f 5d`, then `["S5.pro/hamt2", header, {}, {}]`. A small folder has `"S5.pro"` as its
  first element. `header.sharding` is `{ type: "hamt", config: { bitsPerLevel: 5, maxInlineEntries: 100,
  hashFunction: 0 }, root: { cid, totalEntries, depth, fileCount, savesMayBeLost? } }`.
- **Listing blob** (address: `root.cid`, `1e` and the BLAKE3 hash): `{ version: 2, config, root: <node> }`.
- **Node**: `{ bitmap, children, count, depth }`. One child per bit that is set, in the order of the slots:
  `{ type: "node", cid }` for a further blob or `{ type: "leaf", entries: [[key, entry], …] }`.
- **Key**: `f:<file name>` or `d:<folder name>`. Slot at depth *n*: bits *5n* to *5n + 4* of the xxhash64 of
  the key, counted from the low end.
- **Entry**: the same bytes as for the same file or folder in a small folder.

A large folder with fields or parts this version does not know is **refused** with `S5FolderFormatError`,
because the next save would drop them. Further fields in the folder's own header, with a text as key, are kept as
they are, but not brought up to date. So a field that describes the content of the folder needs a new first element.

### Folders damaged by earlier releases

Beta.58 reads a large folder written by beta.57 or earlier as far as possible and stores it in the new form
with the next save. That save takes longer, once.

| What | Can it be recovered? |
| --- | --- |
| Files without encryption | The content was never lost |
| Subfolders and everything in them | Yes, at once. For public readers after the owner's next save in the folder |
| Files that were listed but not found by name, and files saved by beta.55 or earlier into a large folder | Yes |
| Two versions of one file | Both are kept, the second as `name (recovered 3f9c21ab).ext` |
| Encrypted files | Only with a key your app has kept: `get` throws `S5FileKeyLostError` |
| Times and media types | No. The media type is guessed from the file name (`detailsLost: true`) |
| Saves lost above about 32,000 entries | No. The folder has `savesMayBeLost: true` |

```typescript
import { isS5FileKeyLostError } from "@julesl23/s5js";

try {
  return await s5.fs.get(path);
} catch (err) {
  if (!isS5FileKeyLostError(err) || !myOwnKey) throw err; // the library cannot bring the key back
  const content = await s5.fs.downloadAndDecryptBlob(err.hash, myOwnKey, err.size);
  await s5.fs.put(path, content, { encryption: { algorithm: "xchacha20-poly1305" } }); // with a new key
  return content;
}
```

If one part of such a folder is gone for good, what is there can still be read by name, but the folder can
neither be listed nor saved to.

### Old and new versions side by side

- A release up to beta.57 **refuses** a large folder that beta.58 has saved: `Invalid DirV1 magic string`. In
  beta.47 to beta.49, `put` and `delete` give an error with an **empty message**; the text is in `String(err)`.
  Read it as "please update", never as "not there".
- In those releases `cidToPath` answers `null`, `getByCID` says `CID not found in file system`, `count` 0, and
  `copyDirectory` leaves the large folder out and reports success. Never "copy, then delete" with one of them.
- **beta.47 to beta.49 must not write**: if they cannot see a folder for a moment, they put an empty one in
  its place. A browser tab with beta.55 or earlier can overwrite newer saves for up to 60 seconds: have old
  tabs reloaded.
- Small folders are the same in both directions.

## Directory Utilities (Phase 4)

Phase 4 adds powerful utility classes for recursive directory operations and batch processing.

### DirectoryWalker

The `DirectoryWalker` class provides efficient recursive directory traversal with cursor support for resumable operations.

#### Constructor

```typescript
import { DirectoryWalker } from "@julesl23/s5js";

const walker = new DirectoryWalker(s5.fs, '/home/projects');
```

#### walk(options?)

Recursively traverse a directory tree, yielding entries as they are discovered.

```typescript
interface WalkOptions {
  recursive?: boolean;      // Whether to recurse into subdirectories (default: true)
  maxDepth?: number;        // Maximum depth to traverse
  includeFiles?: boolean;   // Whether to include files in results (default: true)
  includeDirectories?: boolean; // Whether to include directories in results (default: true)
  filter?: (name: string, type: 'file' | 'directory') => boolean;  // Filter entries
  cursor?: string;          // Resume from cursor position
}

interface WalkResult {
  path: string;             // Full path to the entry
  name: string;             // Entry name
  type: 'file' | 'directory'; // Type of entry
  size?: number;            // Size in bytes (for files)
  depth: number;            // Depth from starting directory
  cursor?: string;          // Cursor for resuming
}

// Basic usage
const walker = new DirectoryWalker(s5.fs, "home/projects");
for await (const result of walker.walk()) {
  console.log(`${result.path} (depth: ${result.depth})`);
}

// With options
const walker2 = new DirectoryWalker(s5.fs, "home");
for await (const result of walker2.walk({
  maxDepth: 2,
  filter: (name, type) => !name.startsWith(".")  // Skip hidden files
})) {
  if (result.type === 'file') {
    console.log(`File: ${result.path} (${result.size} bytes)`);
  } else {
    console.log(`Dir: ${result.path}`);
  }
}

// Resumable walk with cursor
const walker3 = new DirectoryWalker(s5.fs, "home/large-dir");
let lastCursor: string | undefined;
try {
  for await (const result of walker3.walk({ cursor: savedCursor })) {
    lastCursor = result.cursor;
    // Process entry...
  }
} catch (error) {
  // Can resume from lastCursor
  await saveResumePoint(lastCursor);
}
```

`walk`, `count`, `copyDirectory` and `deleteDirectory` finish on large folders since beta.58; before, they never
ended. They throw for a folder that is unavailable, or stored in a form this version does not know, instead of
leaving it out.

#### count(options?)

Count entries in a directory tree without loading all data.

```typescript
interface WalkStats {
  files: number;
  directories: number;
  totalSize: number;
}

const walker = new DirectoryWalker(s5.fs, "home/projects");
const stats = await walker.count({ recursive: true });
console.log(`Files: ${stats.files}, Dirs: ${stats.directories}, Size: ${stats.totalSize}`);
```

### BatchOperations

The `BatchOperations` class provides high-level operations for copying and deleting entire directory trees with progress tracking and error handling.

#### Constructor

```typescript
import { BatchOperations } from "@julesl23/s5js";

const batch = new BatchOperations(s5.fs);
```

#### copyDirectory(sourcePath, destPath, options?)

Copy an entire directory tree to a new location.

**Encrypted files stay encrypted (beta.58).** Each copy gets a new key. A file that cannot be decrypted or
encrypted again (its key was lost, or its algorithm is not known) fails: it is counted in `failed`, listed in
`errors`, and nothing of it is stored.

The target must not be inside the source (beta.58: an error; before, it never ended). A file whose name changes when it
is stored fails, see [Path Resolution](#path-resolution).

##### Readable copies and thumbnails from earlier releases

**Beta.57 and earlier stored two things unencrypted: the copies `copyDirectory` made of encrypted files, and the
thumbnails `putImage` and `getThumbnail` made of encrypted images** (`.thumbnails/<image>` next to the image). Whoever
has the address of one can read it, and updating does not change what is stored.

1. **Find them.** Look at every file in the folders you copied to, and in every `.thumbnails` folder next to encrypted
   images: `(await s5.fs.getMetadata(path))?.custom?.encryption` is missing. Do not rely on comparing with the original:
   in a large folder it may have lost that mark itself.
2. **Replace them, at the same path.** Do not delete the copy first: it may be the only version that can still be read.

   ```typescript
   const { mediaType } = (await s5.fs.getMetadata(path))!;
   const content = await s5.fs.get(path);
   await s5.fs.put(path, content, { mediaType, encryption: { algorithm: "xchacha20-poly1305" } });
   ```

3. **The old readable content stays on the portal.** Replacing or deleting a file only changes your folder. If it is
   sensitive, ask the portal's operator to remove it, and treat it as known to others if its address was shared.

```typescript
interface BatchOptions {
  recursive?: boolean;       // Copy subdirectories (default: true)
  onProgress?: (progress: BatchProgress) => void;  // Progress callback
  onError?: "stop" | "continue" | ((error: Error, path: string) => "stop" | "continue");
  cursor?: string;           // Resume from cursor
  preserveMetadata?: boolean; // Preserve file metadata (default: true)
}

interface BatchProgress {
  operation: "copy" | "delete";
  total?: number;
  processed: number;
  currentPath: string;
  cursor?: string;
}

interface BatchResult {
  success: number;
  failed: number;
  errors: Array<{ path: string; error: Error }>;
  cursor?: string;          // For resuming if interrupted
}

// Basic copy
const result = await batch.copyDirectory("home/source", "home/backup");
console.log(`Copied ${result.success} items`);

// With progress tracking
const result = await batch.copyDirectory("home/photos", "archive/photos-2024", {
  onProgress: (progress) => {
    console.log(`Copying ${progress.currentPath} (${progress.processed} done)`);
  },
  onError: "continue"  // Continue on errors
});

if (result.failed > 0) {
  console.log(`Failed to copy ${result.failed} items:`);
  result.errors.forEach(e => console.log(`  ${e.path}: ${e.error.message}`));
}

// Resumable copy
let resumeCursor = savedCursor; // From previous interrupted operation
const result = await batch.copyDirectory("home/large-project", "backup/project", {
  cursor: resumeCursor,
  onProgress: (progress) => {
    // Save cursor periodically for resume capability
    if (progress.processed % 100 === 0) {
      saveCursor(progress.cursor);
    }
  }
});
```

#### deleteDirectory(path, options?)

Delete a directory and optionally all its contents.

```typescript
// Delete empty directory only
await batch.deleteDirectory("home/temp", { recursive: false });

// Delete directory tree
const result = await batch.deleteDirectory("home/old-project", {
  recursive: true,
  onProgress: (progress) => {
    console.log(`Deleting ${progress.currentPath} (${progress.processed}/${progress.total})`);
  }
});

// With error handling
const result = await batch.deleteDirectory("home/cache", {
  recursive: true,
  onError: (error, path) => {
    if (error.message.includes("permission")) {
      console.log(`Skipping protected file: ${path}`);
      return "continue";
    }
    return "stop";
  }
});
```

### Directory Utility Examples

#### Backup with Progress

```typescript
async function backupDirectory(source: string, dest: string) {
  const batch = new BatchOperations(s5.fs);
  const startTime = Date.now();

  console.log(`Starting backup of ${source}...`);

  const result = await batch.copyDirectory(source, dest, {
    onProgress: (progress) => {
      process.stdout.write(`\rProcessed: ${progress.processed} items`);
    },
    onError: "continue"
  });

  const duration = (Date.now() - startTime) / 1000;
  console.log(`\nBackup complete in ${duration}s`);
  console.log(`Success: ${result.success}, Failed: ${result.failed}`);

  if (result.failed > 0) {
    const logPath = `${dest}-errors.log`;
    const errorLog = result.errors.map(e =>
      `${e.path}: ${e.error.message}`
    ).join('\n');
    await s5.fs.put(logPath, errorLog);
    console.log(`Error log saved to ${logPath}`);
  }
}
```

## Media Processing (Phase 5)

Phase 5 introduces a comprehensive media processing foundation with WASM-based image metadata extraction, Canvas fallback, and intelligent browser capability detection.

### MediaProcessor

The `MediaProcessor` class provides unified image metadata extraction with automatic fallback between WASM and Canvas implementations based on browser capabilities.

#### Basic Usage

```typescript
import { MediaProcessor } from "@julesl23/s5js";
// Or for code-splitting:
import { MediaProcessor } from "@julesl23/s5js/media";

// Initialize the processor (auto-detects best strategy)
await MediaProcessor.initialize();

// Extract metadata from an image
const imageBlob = await fetch('/path/to/image.jpg').then(r => r.blob());
const metadata = await MediaProcessor.extractMetadata(imageBlob);

console.log(metadata);
// {
//   width: 1920,
//   height: 1080,
//   format: 'jpeg',
//   size: 245678,
//   hasAlpha: false,
//   dominantColors: [...],
//   aspectRatio: 'landscape',
//   ...
// }
```

#### Initialization Options

```typescript
interface InitializeOptions {
  wasmUrl?: string;          // Custom WASM binary URL
  onProgress?: (percent: number) => void;  // Loading progress callback
}

// With progress tracking
await MediaProcessor.initialize({
  onProgress: (percent) => {
    console.log(`Loading: ${percent}%`);
  }
});

// Force Canvas-only mode (no WASM)
const metadata = await MediaProcessor.extractMetadata(blob, {
  useWASM: false
});

// With timeout
const metadata = await MediaProcessor.extractMetadata(blob, {
  timeout: 5000  // 5 second timeout
});
```

### Image Metadata Extraction

The media processor can extract comprehensive metadata from images:

#### ImageMetadata Interface

```typescript
interface ImageMetadata {
  // Basic properties
  width: number;
  height: number;
  format: 'jpeg' | 'png' | 'webp' | 'gif' | 'bmp' | 'unknown';
  size: number;              // File size in bytes
  hasAlpha: boolean;         // Transparency support

  // Color analysis
  dominantColors?: DominantColor[];
  isMonochrome?: boolean;
  colorSpace?: 'srgb' | 'display-p3' | 'rec2020' | 'unknown';

  // Image characteristics
  aspectRatio?: 'landscape' | 'portrait' | 'square';
  aspectRatioValue?: number; // Numerical ratio (width/height)
  commonAspectRatio?: string; // e.g., "16:9", "4:3", "1:1"

  // Technical details
  bitDepth?: number;         // Bits per channel (8, 16, etc.)
  isProgressive?: boolean;   // Progressive JPEG
  isInterlaced?: boolean;    // Interlaced PNG/GIF
  isAnimated?: boolean;      // Animated GIF/WebP
  frameCount?: number;       // Number of animation frames

  // EXIF data (if available)
  exif?: {
    make?: string;           // Camera manufacturer
    model?: string;          // Camera model
    dateTime?: string;       // Creation date
    orientation?: number;    // EXIF orientation (1-8)
    gpsLocation?: {
      latitude: number;
      longitude: number;
    };
  };

  // Quality metrics
  estimatedQuality?: number; // JPEG quality estimate (0-100)
  histogram?: HistogramData; // Color distribution
  exposureWarning?: 'overexposed' | 'underexposed' | 'normal';

  // Processing metadata
  source: 'wasm' | 'canvas'; // Which engine processed it
  processingTime?: number;   // Milliseconds
  processingSpeed?: 'fast' | 'normal' | 'slow';

  // Validation
  isValidImage: boolean;
  validationErrors?: string[];
}

interface DominantColor {
  hex: string;              // "#FF5733"
  rgb: { r: number; g: number; b: number };
  percentage: number;       // Percentage of image
}
```

### Browser Compatibility Detection

The `BrowserCompat` class automatically detects browser capabilities and selects the optimal processing strategy:

```typescript
import { BrowserCompat } from "@julesl23/s5js/media";

// Check browser capabilities
const capabilities = await BrowserCompat.checkCapabilities();
console.log(capabilities);
// {
//   webAssembly: true,
//   webAssemblyStreaming: true,
//   sharedArrayBuffer: false,
//   webWorkers: true,
//   offscreenCanvas: true,
//   webP: true,
//   avif: false,
//   createImageBitmap: true,
//   webGL: true,
//   webGL2: true,
//   memoryLimit: 2048,
//   performanceAPI: true,
//   memoryInfo: true
// }

// Get recommended processing strategy
const strategy = BrowserCompat.selectProcessingStrategy(capabilities);
console.log(strategy); // 'wasm-worker' | 'wasm-main' | 'canvas-worker' | 'canvas-main'

// Get optimization recommendations
const recommendations = BrowserCompat.getOptimizationRecommendations(capabilities);
recommendations.forEach(rec => console.log(rec));
// ["Consider enabling SharedArrayBuffer for better WASM performance"]
// ["WebP support available - use for better compression"]
```

### Processing Strategies

The media processor automatically selects the best strategy based on browser capabilities:

1. **`wasm-worker`** - WASM in Web Worker (best performance)
2. **`wasm-main`** - WASM in main thread (good performance)
3. **`canvas-worker`** - Canvas in Web Worker (moderate performance)
4. **`canvas-main`** - Canvas in main thread (baseline)

```typescript
// Check current strategy
const strategy = MediaProcessor.getProcessingStrategy();
console.log(`Using ${strategy} for image processing`);
```

### Lazy Loading and Code Splitting

The media processing module supports code-splitting for optimal bundle sizes:

```typescript
// Option 1: Direct import (includes in main bundle)
import { MediaProcessor } from "@julesl23/s5js";

// Option 2: Separate media bundle (recommended)
import { MediaProcessor } from "@julesl23/s5js/media";

// Option 3: Dynamic import (lazy loading)
const { MediaProcessor } = await import("@julesl23/s5js/media");
await MediaProcessor.initialize();

// Option 4: Core-only import (no media features)
import { S5, FS5 } from "@julesl23/s5js/core";  // Lighter bundle without media
```

### Media Processing Examples

#### Extract and Display Image Metadata

```typescript
async function analyzeImage(imagePath: string) {
  const blob = await s5.fs.get(imagePath);
  const metadata = await MediaProcessor.extractMetadata(
    new Blob([blob], { type: 'image/jpeg' })
  );

  console.log(`Image: ${imagePath}`);
  console.log(`Dimensions: ${metadata.width}x${metadata.height}`);
  console.log(`Format: ${metadata.format.toUpperCase()}`);
  console.log(`Size: ${(metadata.size / 1024).toFixed(2)} KB`);
  console.log(`Aspect Ratio: ${metadata.commonAspectRatio || metadata.aspectRatio}`);

  if (metadata.dominantColors) {
    console.log('Dominant Colors:');
    metadata.dominantColors.forEach(color => {
      console.log(`  ${color.hex} (${color.percentage.toFixed(1)}%)`);
    });
  }

  if (metadata.exif) {
    console.log('EXIF Data:', metadata.exif);
  }

  if (metadata.exposureWarning !== 'normal') {
    console.log(`⚠️ Image is ${metadata.exposureWarning}`);
  }
}
```

#### Batch Process Images with Progress

```typescript
async function processImageDirectory(dirPath: string) {
  const walker = new DirectoryWalker(s5.fs, dirPath);
  const imageExtensions = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'];

  let processed = 0;
  let totalSize = 0;
  const formats = new Map<string, number>();

  for await (const entry of walker.walk()) {
    if (entry.type !== 'file') continue;

    const ext = entry.name.substring(entry.name.lastIndexOf('.')).toLowerCase();
    if (!imageExtensions.includes(ext)) continue;

    const blob = await s5.fs.get(entry.path);
    const metadata = await MediaProcessor.extractMetadata(
      new Blob([blob], { type: `image/${ext.substring(1)}` })
    );

    processed++;
    totalSize += metadata.size;
    formats.set(metadata.format, (formats.get(metadata.format) || 0) + 1);

    // Store metadata alongside image
    await s5.fs.put(`${entry.path}.meta.json`, metadata);

    console.log(`Processed ${entry.name}: ${metadata.width}x${metadata.height}`);
  }

  console.log('\nSummary:');
  console.log(`Total images: ${processed}`);
  console.log(`Total size: ${(totalSize / 1024 / 1024).toFixed(2)} MB`);
  console.log('Formats:', Object.fromEntries(formats));
}
```

#### Image Validation and Quality Check

```typescript
async function validateImages(dirPath: string) {
  const issues: Array<{ path: string; issues: string[] }> = [];
  const walker = new DirectoryWalker(s5.fs, dirPath);

  for await (const entry of walker.walk({
    filter: (name) => /\.(jpg|jpeg|png|webp|gif|bmp)$/i.test(name)
  })) {
    if (entry.type !== 'file') continue;

    const blob = await s5.fs.get(entry.path);
    const metadata = await MediaProcessor.extractMetadata(
      new Blob([blob])
    );

    const fileIssues: string[] = [];

    // Check for issues
    if (!metadata.isValidImage) {
      fileIssues.push('Invalid image format');
      if (metadata.validationErrors) {
        fileIssues.push(...metadata.validationErrors);
      }
    }

    if (metadata.width > 4096 || metadata.height > 4096) {
      fileIssues.push(`Very large dimensions: ${metadata.width}x${metadata.height}`);
    }

    if (metadata.estimatedQuality && metadata.estimatedQuality < 60) {
      fileIssues.push(`Low quality: ${metadata.estimatedQuality}/100`);
    }

    if (metadata.exposureWarning && metadata.exposureWarning !== 'normal') {
      fileIssues.push(`Exposure issue: ${metadata.exposureWarning}`);
    }

    if (fileIssues.length > 0) {
      issues.push({ path: entry.path, issues: fileIssues });
    }
  }

  if (issues.length > 0) {
    console.log('Image Quality Issues Found:');
    issues.forEach(({ path, issues }) => {
      console.log(`\n${path}:`);
      issues.forEach(issue => console.log(`  - ${issue}`));
    });
  } else {
    console.log('All images passed validation ✅');
  }
}
```

#### Color Palette Extraction

```typescript
async function extractColorPalette(imagePath: string) {
  const blob = await s5.fs.get(imagePath);
  const metadata = await MediaProcessor.extractMetadata(
    new Blob([blob])
  );

  if (!metadata.dominantColors || metadata.dominantColors.length === 0) {
    console.log('No colors extracted');
    return;
  }

  // Create HTML color palette
  const paletteHtml = `
    <!DOCTYPE html>
    <html>
    <head>
      <title>Color Palette - ${imagePath}</title>
      <style>
        body { font-family: system-ui; padding: 20px; }
        .palette { display: flex; gap: 10px; margin: 20px 0; }
        .color {
          width: 100px;
          height: 100px;
          border-radius: 8px;
          box-shadow: 0 2px 8px rgba(0,0,0,0.1);
          display: flex;
          align-items: flex-end;
          justify-content: center;
          color: white;
          text-shadow: 1px 1px 2px rgba(0,0,0,0.5);
          padding: 8px;
          font-size: 12px;
        }
        .stats { margin-top: 20px; }
      </style>
    </head>
    <body>
      <h1>Color Palette: ${imagePath}</h1>
      <div class="palette">
        ${metadata.dominantColors.map(color => `
          <div class="color" style="background: ${color.hex}">
            ${color.percentage.toFixed(1)}%
          </div>
        `).join('')}
      </div>
      <div class="stats">
        <p>Image: ${metadata.width}x${metadata.height} ${metadata.format}</p>
        <p>Monochrome: ${metadata.isMonochrome ? 'Yes' : 'No'}</p>
        <p>Processing: ${metadata.processingTime}ms via ${metadata.source}</p>
      </div>
      <h2>Color Details</h2>
      <ul>
        ${metadata.dominantColors.map(color => `
          <li>
            <strong>${color.hex}</strong> -
            RGB(${color.rgb.r}, ${color.rgb.g}, ${color.rgb.b}) -
            ${color.percentage.toFixed(2)}%
          </li>
        `).join('')}
      </ul>
    </body>
    </html>
  `;

  await s5.fs.put(`${imagePath}.palette.html`, paletteHtml, {
    mediaType: 'text/html'
  });

  console.log(`Color palette saved to ${imagePath}.palette.html`);
}
```


## FS5 Media Extensions (Phase 6.3)

The FS5 class provides integrated media operations that combine file system functionality with image processing capabilities. These methods use path-based identifiers consistent with FS5's design philosophy.

### putImage()

Upload an image with automatic metadata extraction and thumbnail generation.

```typescript
async putImage(
  path: string,
  blob: Blob,
  options?: PutImageOptions
): Promise<ImageReference>
```

#### Parameters

- **path** (string): File system path where the image will be stored
- **blob** (Blob): Image data to upload
- **options** (PutImageOptions): Optional configuration

#### PutImageOptions

```typescript
interface PutImageOptions {
  generateThumbnail?: boolean;      // Default: true
  thumbnailOptions?: ThumbnailOptions;
  extractMetadata?: boolean;        // Default: true
  progressive?: boolean;            // Default: false
  progressiveOptions?: ProgressiveLoadingOptions;
  // Plus all standard PutOptions (encryption, etc.)
}
```

#### Returns

```typescript
interface ImageReference {
  path: string;              // Path to uploaded image
  thumbnailPath?: string;    // Path to generated thumbnail
  metadata?: ImageMetadata;  // Extracted image metadata
}
```

**Encrypted images**: with the `encryption` option the thumbnail is encrypted too, with a new key of its own
(beta.58). If it cannot be encrypted, it is not stored, and `thumbnailPath` is missing. Earlier releases stored it
readable: see [Readable copies and thumbnails](#readable-copies-and-thumbnails-from-earlier-releases).

**Note**: Content identifiers (CIDs) are not exposed. The path-based API abstracts away content addressing - files are identified by paths.

#### Example

```typescript
// Basic usage
const imageFile = await fetch('/photo.jpg').then(r => r.blob());
const result = await s5.fs.putImage('home/photos/vacation.jpg', imageFile);

console.log(`Uploaded to: ${result.path}`);
console.log(`Thumbnail at: ${result.thumbnailPath}`);
console.log(`Dimensions: ${result.metadata.width}x${result.metadata.height}`);

// With custom options
const result = await s5.fs.putImage('home/photos/portrait.jpg', imageFile, {
  generateThumbnail: true,
  thumbnailOptions: {
    maxWidth: 256,
    maxHeight: 256,
    quality: 85,
    format: 'webp'
  },
  extractMetadata: true
});

// Skip thumbnail generation
const result = await s5.fs.putImage('home/photos/raw.jpg', imageFile, {
  generateThumbnail: false
});
```

### getThumbnail()

Retrieve or generate a thumbnail for an image. The thumbnail of an encrypted image is stored encrypted (beta.58). One
that is stored already is returned as it is, also a readable one from an earlier release, if it is stored as `image/jpeg`, `image/png`,
`image/webp`, `image/gif`, `image/avif` or `image/bmp`. Anything else found in its place is ignored, and the thumbnail is made again (beta.62).

```typescript
async getThumbnail(
  path: string,
  options?: GetThumbnailOptions
): Promise<Blob>
```

#### Parameters

- **path** (string): Path to the image file
- **options** (GetThumbnailOptions): Optional configuration

#### GetThumbnailOptions

```typescript
interface GetThumbnailOptions {
  thumbnailOptions?: ThumbnailOptions;  // Used if generating on-demand
  cache?: boolean;                       // Cache generated thumbnail (default: true)
}
```

#### Example

```typescript
// Get pre-generated thumbnail
const thumbnail = await s5.fs.getThumbnail('home/photos/vacation.jpg');
const url = URL.createObjectURL(thumbnail);
document.querySelector('img').src = url;

// Generate on-demand with custom size
const thumbnail = await s5.fs.getThumbnail('home/photos/large.jpg', {
  thumbnailOptions: {
    maxWidth: 128,
    maxHeight: 128
  },
  cache: true  // Save generated thumbnail for future use
});
```

### getImageMetadata()

Extract metadata from a stored image.

```typescript
async getImageMetadata(path: string): Promise<ImageMetadata>
```

#### Example

```typescript
const metadata = await s5.fs.getImageMetadata('home/photos/vacation.jpg');

console.log(`Format: ${metadata.format}`);
console.log(`Size: ${metadata.width}x${metadata.height}`);
console.log(`Aspect: ${metadata.aspectRatio}`);
if (metadata.exif) {
  console.log(`Camera: ${metadata.exif.make} ${metadata.exif.model}`);
}
```

### createImageGallery()

Batch upload multiple images with thumbnails and manifest generation.

```typescript
async createImageGallery(
  galleryPath: string,
  images: ImageUpload[],
  options?: CreateImageGalleryOptions
): Promise<ImageReference[]>
```

#### Parameters

- **galleryPath** (string): Directory path for the gallery
- **images** (ImageUpload[]): Array of images to upload
- **options** (CreateImageGalleryOptions): Optional configuration

#### CreateImageGalleryOptions

```typescript
interface CreateImageGalleryOptions {
  concurrency?: number;              // Parallel uploads (default: 4)
  generateThumbnails?: boolean;      // Generate thumbnails (default: true)
  thumbnailOptions?: ThumbnailOptions;
  onProgress?: (completed: number, total: number) => void;
  createManifest?: boolean;          // Create manifest.json (default: true)
}
```

#### Example

```typescript
// Prepare images
const images = [
  { name: 'photo1.jpg', blob: await fetch('/img1.jpg').then(r => r.blob()) },
  { name: 'photo2.jpg', blob: await fetch('/img2.jpg').then(r => r.blob()) },
  { name: 'photo3.jpg', blob: await fetch('/img3.jpg').then(r => r.blob()) }
];

// Upload gallery with progress tracking
const results = await s5.fs.createImageGallery('home/galleries/vacation', images, {
  concurrency: 2,
  generateThumbnails: true,
  thumbnailOptions: {
    maxWidth: 256,
    maxHeight: 256,
    quality: 85
  },
  onProgress: (completed, total) => {
    console.log(`Uploaded ${completed}/${total} images`);
  },
  createManifest: true
});

// Access the manifest
const manifestData = await s5.fs.get('home/galleries/vacation/manifest.json');
const manifest = JSON.parse(manifestData);
console.log(`Gallery contains ${manifest.count} images`);
```

#### Gallery Manifest Structure

```typescript
interface GalleryManifest {
  created: string;      // ISO 8601 timestamp
  count: number;        // Number of images
  images: Array<{
    name: string;       // Image filename
    path: string;       // Full path to image
    thumbnailPath?: string;    // Path to thumbnail
    metadata?: ImageMetadata;  // Image metadata
  }>;
}
```

### Path-Based Design Philosophy

FS5 media extensions follow the path-based API design:

- **Paths are identifiers**: Files are accessed by filesystem paths, not content hashes
- **Content addressing abstracted**: The underlying S5 content-addressed storage is an implementation detail
- **Simple, familiar interface**: Works like traditional file systems
- **No CID exposure**: Content identifiers (CIDs) are not exposed in the public API

This design makes the API:
- Easier to use for web developers
- Consistent with file system semantics
- Independent of underlying storage implementation

For advanced use cases requiring content addressing, access the internal `FileRef` structures through the S5Node API.

## Cross-Identity Public Directory Access (beta.46, beta.47)

Enables reading files and discovering registry keys from another user's public (unencrypted) directory tree. This powers multi-user workflows where operators publish data and viewers read it (beta.46), and live-subscription use cases where one identity subscribes to updates under another identity's tree via `registryListen(pk)` (beta.47).

### How It Works

FS5 child directories are stored unencrypted — only the root directory is encrypted. The barrier to cross-identity reads is that outsiders cannot compute the directory's registry public key (derived from the owner's identity). Three methods solve that:

1. **Operator** extracts the directory's public key via `getPublicDirectoryKey()` and shares it
2. **Viewer** uses that key to read files via `readFromPublicDirectory()` (no identity required)
3. **Viewer** walks into any sub-directory under the shared key and gets its pubkey via `getPublicDirectoryKeyFrom()` — ready to pass to `api.registryListen(pk)` for live updates without polling

### getPublicDirectoryKey()

Extract the 32-byte Ed25519 public key for a directory's registry entry. Requires an initialized identity.

```typescript
async getPublicDirectoryKey(path: string): Promise<Uint8Array>
```

**Parameters:**
- `path` — Directory path (e.g., `"home/public/storefront"`)

**Returns:** 32-byte `Uint8Array` (Ed25519 public key without the 0xed multikey prefix)

```typescript
// Operator: extract and share the key
const pubKey = await s5.fs.getPublicDirectoryKey("home/public/storefront");
const keyString = base64url(pubKey); // Share this with viewers
```

### readFromPublicDirectory()

Read a file from another user's unencrypted directory tree. Does **not** require identity — only needs network access (`this.api`).

```typescript
async readFromPublicDirectory(
  remotePubKey: Uint8Array,
  subpath: string
): Promise<Uint8Array | undefined>
```

**Parameters:**
- `remotePubKey` — 32-byte Ed25519 public key (from `getPublicDirectoryKey`)
- `subpath` — Path within the remote directory (e.g., `"config/brand.json"`)

**Returns:** Raw file bytes as `Uint8Array`, or `undefined` if the directory does not hold the file, the path is invalid, or the file is encrypted.

**Throws:** If `remotePubKey` is not exactly 32 bytes. **Since beta.57**, when the directory *does* hold the file but its content cannot be fetched: `S5DirectoryLoadError` — `reason: 'blob-unavailable'` (`retryable: true`, with `attempts` and `retryAfterMs`) or `reason: 'blob-not-found'` (`retryable: false`; every portal answered its authoritative "not stored"). It used to return `undefined` for both, so a missing blob read like an absent file.

```typescript
// Viewer: read from operator's public directory
const data = await viewerFs.readFromPublicDirectory(operatorPubKey, "config/brand.json");
if (data) {
  const config = JSON.parse(new TextDecoder().decode(data));
}
```

### getPublicDirectoryKeyFrom()

Resolve the 32-byte Ed25519 registry public key for any directory path under another user's public tree. Does **not** require identity. The returned pubkey is ready to pass to `api.registryListen(pk)` for live subscriptions.

```typescript
async getPublicDirectoryKeyFrom(
  remotePubKey: Uint8Array,
  subpath: string
): Promise<Uint8Array | undefined>
```

**Parameters:**
- `remotePubKey` — 32-byte Ed25519 public key (from `getPublicDirectoryKey`, or a shared root pubkey)
- `subpath` — Path within the remote directory (e.g., `"followers/alice/follow"`). Empty string or `"/"` returns the input `remotePubKey` unchanged (pass-through).

**Returns:** 32-byte `Uint8Array` (Ed25519 public key without the 0xed multikey prefix), or `undefined` if any segment is missing, the final segment is a file, the link is immutable (`fixed_hash_blake3`), or an intermediate directory is encrypted.

**Throws:** If `remotePubKey` is not exactly 32 bytes.

```typescript
// Viewer: discover the registry pubkey for a follower's follow-record dir
const followPk = await viewerFs.getPublicDirectoryKeyFrom(
  followerRootPubKey,
  "home/platform/acme/follow"
);
if (followPk) {
  // Subscribe to live updates — no polling
  for await (const entry of api.registryListen(followPk)) {
    handleFollowEvent(entry);
  }
}
```

### Behaviour Details

#### `readFromPublicDirectory()`

| Scenario | Result |
|----------|--------|
| File found | `Uint8Array` (raw bytes) |
| File not in the directory | `undefined` |
| File in the directory, content blob unavailable | throws `S5DirectoryLoadError` `'blob-unavailable'` (retryable) — **beta.57** |
| File in the directory, every portal says "not stored" | throws `S5DirectoryLoadError` `'blob-not-found'` (not retryable) — **beta.57** |
| Directory segment missing | `undefined` |
| Directory below an old large folder whose address was dropped | throws `S5DirectoryLoadError` `'link-lost'` until its owner saves there — **beta.58** (before: `undefined`) |
| No registry entry for key | `undefined` |
| Encrypted file | `undefined` (viewer cannot decrypt) |
| Encrypted directory | `undefined` (defensive — child dirs are unencrypted in practice) |
| Empty subpath | `undefined` |
| Invalid key length | Throws `Error` |

#### `getPublicDirectoryKeyFrom()`

| Scenario | Result |
|----------|--------|
| Directory found on a mutable-registry (Ed25519) link | 32-byte `Uint8Array` pubkey |
| Empty subpath (`""` or `"/"`) | input `remotePubKey` unchanged (pass-through) |
| Any segment missing | `undefined` |
| A segment whose address an earlier release dropped | throws `S5DirectoryLoadError` `'link-lost'` — **beta.58** |
| Final segment is a file, not a directory | `undefined` |
| Any segment is a `fixed_hash_blake3` (immutable) link | `undefined` (no registry entry to subscribe to) |
| No registry entry for remote pubkey | `undefined` |
| Encrypted intermediate directory | `undefined` (defensive) |
| Invalid key length | Throws `Error` |

### End-to-End Example

```typescript
// === Operator (one-time setup) ===
await operatorFs.put("home/storefront/catalogue.json", catalogueData);
const pubKey = await operatorFs.getPublicDirectoryKey("home/storefront");
// Share pubKey with viewers (e.g., store in platform config)

// === Viewer A (reading files) ===
const viewerFs = new FS5(api); // No identity needed
const data = await viewerFs.readFromPublicDirectory(pubKey, "catalogue.json");
const catalogue = JSON.parse(new TextDecoder().decode(data!));

// === Viewer B (live-subscribing to a sub-directory) ===
const subPk = await viewerFs.getPublicDirectoryKeyFrom(pubKey, "news");
if (subPk) {
  for await (const entry of api.registryListen(subPk)) {
    // Fires on every update to the "news" directory
    refreshNewsFeed(entry);
  }
}
```

## indexd Backend (experimental)

> **Experimental.** Measured and tried out on sia.storage with Chrome and Node on 2026-12-30, by one account with two devices. Not tried: Safari,
> phones, a full account. The names below may still change.

The usual S5.js stores data through a portal and the S5 network. With `@julesl23/s5js/indexd` a user stores it in
**their own Sia storage account** instead (an [indexd](https://sia.storage) indexer, by default `https://sia.storage`).
There is no portal, no S5 peer and no server of yours. The file system is the same `FS5` with the same paths and calls.

The two do not share data: a folder saved through a portal is not visible here, and the other way round.

### What you need

```bash
npm install @julesl23/s5js@indexd @siafoundation/sia-storage@0.2.0
```

- **The Sia SDK in exactly this version.** It is an optional peer dependency: S5.js without `/indexd` neither needs nor loads it.
- **Browser:** WebTransport (Chrome 97, Firefox 114, Safari 26.4 or newer) and https. Not through iCloud Private Relay.
- **Node.js:** macOS, Windows, or Linux with **glibc 2.38 or newer** (Ubuntu 24.04, Debian 13; not Ubuntu 22.04, not Alpine).
- **The Sia SDK runs in a Web Worker**, so that large uploads do not make the page stand still. Vite (5 and 8) and webpack 5 find it by themselves. If the worker cannot be
  started (a Content Security Policy without `worker-src 'self'`, a bundler that does not know workers), everything works in the page, and an upload of more than 24 MiB can
  stop it for up to about a second. With `localStorage.debug = 's5js:indexd'` the console says so.
- **webpack 5** stops at `fs`, `url` and `path`, which only the Node.js side uses. Tell it to leave them out: `resolve: { fallback: { fs: false, url: false, path: false } }`. Vite needs nothing.
- **An App ID**, once for your app: run `generateAppId()`, put the result into your source, and never change it.
  *Another ID means other, empty storage for every user.*

### Connecting

```ts
import { S5Indexd } from '@julesl23/s5js/indexd';

const result = await S5Indexd.connect({
  seedPhrase,                                    // the user's S5 seed phrase; used on this device only, not stored
  app: { id: APP_ID, name: 'Notes', description: 'Your notes', serviceUrl: 'https://notes.example' },
});

let s5;
if (result.status === 'approval-required') {
  // First time on this device: the user approves the app on a page of the indexer.
  button.onclick = () => window.open(result.approvalUrl);   // from a click, or the browser blocks it; always an https address
  s5 = await result.approved();                             // rejects with S5IndexdApprovalError / S5IndexdAppLimitError
} else {
  s5 = result.s5;                                           // later: at once, also without a connection
}

s5.on('status', (event) => { /* see "Events" */ });
await s5.fs.put('home/notes/a.txt', 'hello');
```

| Option | Meaning |
|---|---|
| `indexerUrl` | Another indexer. Default `https://sia.storage`. Must be https; http only for this machine (`http://localhost:9982`). The same goes for `app.serviceUrl`, `app.logoUrl` and `app.callbackUrl` |
| `storage` | Where saves are kept on the device. Browser: IndexedDB. **Node: required**, `directoryStore('/var/lib/my-app')`; one process per folder (after a crash of another container on the same volume, the next one waits up to 15 seconds). It is created readable for its own user only. `'memory'`: for tests and short scripts, where "saved" means nothing until `flush()` has resolved |
| `upload.everyMs`, `upload.meteredEveryMs` | How often changes are uploaded while they keep coming: 5 and 60 minutes, both at least 5. A larger `everyMs` saves traffic and leaves the user's last changes on one device for longer |
| `warnBeforeClosing` | `false`: the browser does not ask "Leave site?" while changes are not uploaded. Default `true` |
| `maxWaitingBytes` | How much may wait on the device (default 1 GiB) |
| `autoMaintain` | `false`: cleanup runs only when you call `maintain()` |

If `approved()` rejects, call `connect()` again: a link can be used once.

### Saved is not uploaded

This is the one difference every app must know. **`put` resolves when the change is on this device**, encrypted and
flushed to disk. It is uploaded later, together with others.

| A change is | It survives | It does not survive |
|---|---|---|
| **saved** (`put` has resolved) | a closed tab, a crash, a restart | the loss of the device; the user clearing the browser's data |
| **uploaded** (`uploaded` event, `flush()` has resolved) | the loss of the device | |

- **When uploads run:** 15 seconds after the last change; at once when the user leaves the app, opens it again with changes left from before, or when 40 MiB of new
  files are waiting. While somebody goes on changing things without a break, every 5 minutes. Somebody who makes many short breaks gets a few uploads at once and then one every
  5 minutes; two are always kept for leaving. **On a metered connection** (mobile data, as far as the browser says so): a minute after the first change, then every 60 minutes.
- **Closing the page while something is not uploaded:** the upload begins, and the browser asks "Leave site?". Browsers choose the words, and ask only if the user has done something in
  the page. Phones usually do not ask.
- **Show your users whether they are safe.** Nobody can know that work which looks saved is on one device only:

  ```ts
  const show = () => {
    const { waiting, blocked } = s5.status();
    badge.textContent = waiting.folders === 0 ? 'All changes saved online' : blocked ? 'Saved on this device only' : 'Saving online …';
  };
  s5.on('status', show);
  show();
  ```
- **`await s5.flush()`** uploads now and resolves when everything saved before the call is stored. Use it before you tell a server that
  the data is there, and at the end of a script. Do not call it after every save: each call sends about 70 MiB.
  It takes a few seconds, but **just after the app was opened it can take a minute or more**, so do not let a user wait for it without saying so.
- **What can still be lost:** changes of the last seconds if the page is closed in spite of the question, and everything since the last upload if the device was offline. They wait on the
  device until the app is opened again. If the device is lost or erased in between, those changes are lost, and nobody can know that they existed.
- **A browser may delete what it stores:** Safari after seven days without a visit, any browser when the disk is full, a private window when it is
  closed. `s5.status().localStorage.persistent` says whether the browser has promised to keep it.
- **More than 1 GiB waiting:** `put` rejects with `S5IndexdWaitingLimitError`. Nothing was saved, and nothing saved earlier is touched. Deletes and
  smaller versions always pass.

```ts
s5.status();         // { online, waiting: { files, bytes, since, … }, uploading, lastUploadAt, blocked?, storage, localStorage }
await s5.waiting();  // paths that are only on this device, so an app can mark them
```

### Two devices

A device that was offline puts its changes onto what others have stored meanwhile. Nothing that was saved is thrown away:

- Changes in different files are simply joined.
- **If both devices changed the same file, both are kept.** The stored one keeps the name. This device's version is stored beside it:

  ```
  <name> (conflict YYYY-MM-DD xxxx).<extension>          a (conflict 2026-12-21 3f9c).txt
  ```

  The pattern never changes. `parseConflictCopyName(name)` returns `{ originalName, date }` or `undefined`. The app gets one
  `conflict` event for each copy, also if it was closed when the copy was made.
- Versions are compared, not calls. Saving the content a file already has, or moving a file away and back, is no change, so another device's newer
  version stays.
- A delete never removes a version this device has not seen, and a folder is not removed if another device has put something into it.

**Read a file again after `conflict` or `folders-changed`, before you save it.** An app that saves its old text from memory would
replace the other device's. After a conflict the library catches this once, by making a second copy; after `folders-changed` it cannot.

**Many writers under one seed** (several servers, a group of agents): *let each writer save only into its own folder
(`home/agents/<name>/…`), and let every shared file have exactly one writer.* Everyone may read everything. Writers that share a folder refuse each
other's uploads, and each refusal costs its 70 MiB again: with ten busy writers in one folder about a quarter of the uploads, with fifty four out of five.
Such a writer gets `upload-blocked` with `write-conflict`. Within one program, use one `S5Indexd` instance for all.

### Events

`s5.on('status', listener)` returns a function that removes the listener. Every open tab gets every event.

| `event.type` | When |
|---|---|
| `waiting` | Something is waiting where nothing was before |
| `uploaded` | `paths` (folders) are stored; `remaining` files still wait |
| `upload-blocked` | Uploads have stopped: `reason`, `error`, sometimes `path` |
| `upload-resumed` | They work again |
| `conflict` | `path`, and `copyPath` if this device's version is now beside it. Without `copyPath` a delete was not carried out |
| `folders-changed` | Folders opened here look different: `paths` |
| `write-superseded` | An upload lost against another one of the same seconds. Its changes are being put back; nothing to do |
| `space-freeing` | A delete was uploaded while the storage is full: `bytes` come back at `from`, at the earliest |
| `cleanup-stopped` | Cleanup deleted nothing, and why |

`reason` is one of `offline`, `indexer-unavailable`, `storage-full`, `approval-withdrawn`, `account-emptied`, `access-refused`, `clock`,
`update-required`, `folder-unreadable`, `local-storage`, `too-slow`, `write-conflict`. **Saves go on in all of these cases.**

### When the user withdraws the approval

If a user removes the app from their Sia account (sia.storage calls it "Disconnect" and warns before), **the app's data there is deleted for good**.
Approving again gives empty storage. Give your app a name of its own: users see it in that list. The library tells the cases
apart and never uploads into an emptied account by itself, because the user may have wanted the data gone.

| `reason` | Tell the user something like |
|---|---|
| `approval-withdrawn` (`filesHere`, `filesNotUploaded`) | "This app no longer has access to your Sia storage. The files it kept there are being deleted, and approving the app again will not bring them back. This device still has 12 files, 3 of which were never uploaded. Do not clear the browser's data." |
| `clock` | "This device's clock is wrong. Uploads continue when it has been corrected. Nothing has been deleted." |
| `access-refused` | "Your Sia storage refuses this app." The reason is not known, so do not say that files are gone |
| `account-emptied` (`filesHere`, `filesGone`) | "The app is connected again, but its storage is empty. This device still has 12 files. Upload them? 240 files that were only in the storage are gone." |

```ts
const step = await s5.requestApproval();          // a new link, as from connect()
await step.approved();                            // S5IndexdApprovalError 'removal-in-progress': try again in about 15 minutes
await s5.resolveEmptiedAccount('upload');         // or 'discard'. Only after asking the user
```

### Full storage

Saves go on, and deletes still go up. **Deleted space comes back after 24 hours at the earliest**, and only while the app is open, because old versions are kept that long.
`space-freeing` and `s5.status().storage.freeing` say how much and when, for example "Deleted. About 5 GB will be free from tomorrow, 10:05, when the app is open."
If `bytes` is 0, the files shared their storage with files that are still there: "The space comes back only when the app tidies up."

`await s5.account()` returns `{ maxBytes, usedBytes, remainingBytes }`. `await s5.maintain()` deletes old versions and merges nearly empty
storage; it also runs by itself, once a day after an upload or while the storage is full.

### What it costs

Sia stores in slabs. **Every upload sends about 70 MiB (57 to 79 measured) and uses 12 MiB of the account, however little has changed.** That is why uploads are collected.

| `everyMs` | Sent per hour, at most, per device | Used per hour |
|---|---|---|
| 5 minutes (default, the least) | about 840 MiB | 144 MiB |
| 15 minutes | about 280 MiB | 48 MiB |
| 60 minutes (metered) | about 70 MiB | 12 MiB |

Replaced versions stay for up to two days: at most about 2.3 GiB for an app in use 8 hours a day at the default, 770 MiB at 15 minutes, and up to 6.8 GiB for one that
saves day and night at the default. An hour can begin with up to six uploads more than the table says.

### Closing, signing out, updating

- `await s5.close()` stops and returns how many changes are waiting. They stay on the device, encrypted.
- `await s5.signOut()` removes everything of this user from the device. While changes wait it removes nothing and rejects with
  `S5IndexdWaitingChangesError`; call `flush()` first, or `signOut({ discardWaiting: true })` after asking the user.
- **An old tab beside a new release of your app:** if the new one has converted the storage, every call in the old tab rejects with
  `S5IndexdUpdateRequiredError` (`reason: 'newer-tab'`, `saved: false`). *Do not reload by yourself.* Keep the unsaved content where the page finds it after a
  reload (`sessionStorage`), ask the user, reload, and save it again.

### Errors

Each class has a stable `code`, `retryable`, and a guard (`isS5IndexdStorageFullError(e)` and so on), exported from `@julesl23/s5js/indexd`. The text of the
indexer or SDK, if any, is in `indexerText`.

| Class | From | Meaning |
|---|---|---|
| `S5IndexdLocalStorageError` | `put` and other changes | The device could not store it. **Nothing was saved** |
| `S5IndexdWaitingLimitError` | `put` and other changes | Too much is waiting. **Nothing was saved** |
| `S5IndexdUpdateRequiredError` | every call, `flush()`, `connect()` | A newer release is in use |
| `S5IndexdStorageFullError` | `flush()` | With `freeing` and `reserveBytes` |
| `S5IndexdWriteConflictError` | `flush()` | Other devices were first, three times in a row |
| `S5IndexdAccountEmptiedError` | `flush()` | The app has to decide first |
| `S5IndexerUnavailableError` | `flush()`, `account()`, reads with `fresh: true` | No connection, or no proper answer. Retryable |
| `S5IndexdApprovalError`, `S5IndexdAppLimitError`, `S5IndexdEnvironmentError` | connecting | See `reason` |
| `S5IndexdWaitingChangesError` | `signOut()` | |
| `S5IndexdUnsupportedError` | see below | |
| `S5IndexdClosedError` | every call after `close()` or `signOut()` | |

Reads give the same errors as with a portal (`S5DirectoryLoadError`, `S5BlobUnavailableError`, …). A folder this device has never opened cannot be read or
changed offline.

### Not supported in this version

`getPublicDirectoryKey`, `getPublicDirectoryKeyFrom`, `readFromPublicDirectory`, `uploadBlobWithoutEncryption`, `uploadBlobEncrypted`, `uploadFileEncrypted`,
`openFileEncrypted`, `forgetUpload` and paths that begin with `fs5://` reject with `S5IndexdUnsupportedError`. There is no sharing between users. A file is read and
saved in one piece, so its size is limited by memory and by `maxWaitingBytes`.

### Security

- The seed phrase, the Sia recovery phrase made from it and the App Key never leave the device, are never logged, and are returned by no call. **Never send them to your server**, and
  never use one user's for another. If an App Key leaks, the user has to remove the app from their Sia account.
- Everything on the device is encrypted with a key made from the seed, names and paths included. Somebody who can write to the device's storage but does not know the seed can delete it or put an older state back, but not change it unnoticed. Everything in the Sia account is encrypted by the Sia SDK.
- The user's S5 seed plus their Sia account restore everything that was uploaded, on any device. Without the seed nothing can be read.

## Performance Considerations

- **Directory Caching**: Directory metadata is cached during path traversal
- **Efficient Pagination**: Use cursors to avoid loading entire large directories
- **Batch Registry Updates**: Multiple operations in succession are optimised
- **Network Latency**: Operations require network round-trips to S5 portals
- **CBOR Efficiency**: Object data is stored efficiently using CBOR encoding
- **HAMT Performance**: Automatic sharding maintains O(log n) performance for large directories
- **Walker Efficiency**: DirectoryWalker uses depth-first traversal with lazy loading
- **Batch Operations**: Progress callbacks allow for UI updates without blocking
- **Resumable Operations**: Cursor support enables efficient resume after interruption
- **WASM Loading**: WebAssembly module is loaded once and cached for reuse
- **Image Processing**: Large images (>50MB) are automatically sampled for performance
- **Memory Management**: WASM module includes automatic memory cleanup
- **Code Splitting**: Media features can be loaded separately from core functionality

## Performance Testing

To run performance benchmarks and verify HAMT efficiency:

### Local Mock Benchmarks (Fast)

```bash
# Basic HAMT verification
node test/integration/test-hamt-local-simple.js

# Comprehensive scaling test (up to 100K entries)
node test/integration/test-hamt-mock-comprehensive.js
```

### Real Portal Benchmarks (Network)

```bash
# Minimal real portal test
node test/integration/test-hamt-real-minimal.js

# HAMT activation threshold test
node test/integration/test-hamt-activation-real.js

# Full portal performance analysis
node test/integration/test-hamt-real-portal.js
```

See [BENCHMARKS.md](./BENCHMARKS.md) for detailed performance results.

## Bundle Size Optimization

The Enhanced S5.js library implements several strategies to minimize bundle size:

### Export Paths

Different export paths allow you to include only what you need:

```javascript
// Full bundle (273KB uncompressed, 70KB gzipped)
import { S5, MediaProcessor } from "@julesl23/s5js";

// Core only - no media features (195KB uncompressed, 51KB gzipped)
import { S5, FS5 } from "@julesl23/s5js/core";

// Media only - for lazy loading (79KB uncompressed, 19KB gzipped)
import { MediaProcessor } from "@julesl23/s5js/media";
```

### Tree Shaking

The library is configured with `sideEffects: false` for optimal tree shaking:

```json
{
  "sideEffects": false,
  "exports": {
    ".": "./dist/src/index.js",
    "./core": "./dist/src/exports/core.js",
    "./media": "./dist/src/exports/media.js"
  }
}
```

### Bundle Analysis

Run the bundle analyzer to monitor sizes:

```bash
node scripts/analyze-bundle.js
```

Output shows module breakdown:
- Core functionality: ~195KB (51KB gzipped)
- Media processing: ~79KB (19KB gzipped)
- File system: ~109KB (24KB gzipped)
- Total bundle: ~273KB (70KB gzipped)

## Advanced CID API

### Overview

The Advanced CID API provides direct access to Content Identifiers (CIDs) for power users who need content-addressed storage capabilities. This API is available as a separate export (`s5/advanced`) and does not affect the simplicity of the standard path-based API.

**When to use the Advanced API:**
- You need to reference content by its cryptographic hash
- Building content-addressed storage applications
- Implementing deduplication or content verification
- Working with distributed systems that use CIDs
- Need to track content independently of file paths

**When to use the Path-based API:**
- Simple file storage and retrieval (most use cases)
- Traditional file system operations
- When paths are more meaningful than hashes
- Building user-facing applications

### Installation

```typescript
import { S5 } from '@julesl23/s5js';
import { FS5Advanced, formatCID, parseCID, verifyCID } from '@julesl23/s5js/advanced';
```

### FS5Advanced Class

The `FS5Advanced` class wraps an `FS5` instance to provide CID-aware operations.

#### Constructor

```typescript
const advanced = new FS5Advanced(s5.fs);
```

**Parameters:**
- `fs5: FS5` - The FS5 instance to wrap

**Throws:**
- `Error` if fs5 is null or undefined

#### pathToCID(path, options?)

Extract the CID (Content Identifier) from a file or directory path.

```typescript
async pathToCID(path: string, options?: { fresh?: boolean }): Promise<Uint8Array>
```

**Parameters:**
- `path: string` - The file or directory path
- `options.fresh?: boolean` - bypass the directory cache on every directory read (beta.56).
  A directory that cannot be loaded right now throws a retryable `S5DirectoryLoadError`,
  never `Path not found`.

**Returns:**
- `Promise<Uint8Array>` - The CID as a 32-byte Uint8Array

**Throws:**
- `Error` if path does not exist

**Example:**

```typescript
const s5 = await S5.create({ initialPeers: ["wss://z2D...@s5.example.com/s5/p2p"] });
await s5.recoverIdentityFromSeedPhrase(seedPhrase);

const advanced = new FS5Advanced(s5.fs);

// Store a file
await s5.fs.put('home/data.txt', 'Hello, World!');

// Extract its CID
const cid = await advanced.pathToCID('home/data.txt');
console.log(cid); // Uint8Array(32) [...]

// Format for display
const formatted = formatCID(cid, 'base32');
console.log(formatted); // "bafybeig..."
```

#### pathToBlobCID(path)

Get the full BlobIdentifier CID for a file path. Unlike `pathToCID()` which returns the raw 32-byte hash, this method returns the full BlobIdentifier string that includes the file size, which is required by S5 portals for downloading.

```typescript
async pathToBlobCID(path: string): Promise<string>
```

**Parameters:**
- `path: string` - The file path (not directories)

**Returns:**
- `Promise<string>` - The BlobIdentifier CID as a base32 string (59 chars)

**Throws:**
- `Error` if path does not exist
- `Error` if path is a directory (only works for files)

**Example:**

```typescript
const s5 = await S5.create({ initialPeers: ["wss://z2D...@s5.example.com/s5/p2p"] });
await s5.recoverIdentityFromSeedPhrase(seedPhrase);

const advanced = new FS5Advanced(s5.fs);

// Store a file
await s5.fs.put('home/photo.jpg', imageData);

// Get BlobIdentifier CID for sharing/downloading
const blobCID = await advanced.pathToBlobCID('home/photo.jpg');
console.log(blobCID); // "uaah6c..." (59 chars with file size encoded)

// Use with downloadByCID
const data = await s5.downloadByCID(blobCID);
```

**CID Format Comparison:**

| Method | Returns | Length | Use Case |
|--------|---------|--------|----------|
| `pathToCID()` | Raw BLAKE3 hash | 32 bytes | Verification, deduplication |
| `pathToBlobCID()` | BlobIdentifier string | 59 chars | Portal downloads, sharing |

For most download/sharing use cases, use `pathToBlobCID()` as it contains the file size metadata required by portals.

#### cidToPath(cid)

Find the path for a given CID. If multiple paths have the same CID, returns the first user path found (excludes temporary `.cid/` paths).

```typescript
async cidToPath(cid: Uint8Array): Promise<string | null>
```

**Parameters:**
- `cid: Uint8Array` - The CID to search for (must be 32 bytes)

**Returns:**
- `Promise<string | null>` - The path if found, null if not found

**Throws:**
- `Error` if CID size is invalid
- The load error (`S5DirectoryLoadError`, `S5FolderFormatError`) if the CID was not found and a part of the tree
  could not be read. `null` is a certain answer (since beta.58 also when a part is gone for good, `'blob-not-found'`)

**Example:**

```typescript
const cid = await advanced.pathToCID('home/data.txt');

// Find path from CID
const path = await advanced.cidToPath(cid);
console.log(path); // "home/data.txt"

// Unknown CID returns null
const unknownCID = new Uint8Array(32);
const result = await advanced.cidToPath(unknownCID);
console.log(result); // null
```

#### getByCID(cid)

Retrieve data directly by its CID, without knowing the path.

```typescript
async getByCID(cid: Uint8Array): Promise<any>
```

**Parameters:**
- `cid: Uint8Array` - The CID to retrieve (must be 32 bytes)

**Returns:**
- `Promise<any>` - The data associated with the CID

**Throws:**
- `Error` if CID is not found or invalid size
- The load error if a part of the tree could not be read, as `cidToPath`

**Example:**

```typescript
// Store data
await s5.fs.put('home/document.txt', 'Important data');

// Get CID
const cid = await advanced.pathToCID('home/document.txt');

// Later, retrieve by CID alone
const data = await advanced.getByCID(cid);
console.log(data); // "Important data"

// Works with any data type
await s5.fs.put('home/config.json', { setting: 'value' });
const configCID = await advanced.pathToCID('home/config.json');
const config = await advanced.getByCID(configCID);
console.log(config); // { setting: 'value' }
```

#### putByCID(data)

Store data in content-addressed storage and return its CID. The data is stored but not assigned a user-visible path.

```typescript
async putByCID(data: any): Promise<Uint8Array>
```

**Parameters:**
- `data: any` - The data to store

**Returns:**
- `Promise<Uint8Array>` - The CID of the stored data

**Example:**

```typescript
// Store data and get its CID
const cid = await advanced.putByCID('Temporary content');
console.log(formatCID(cid)); // "bafybeih..."

// Retrieve it later by CID
const data = await advanced.getByCID(cid);
console.log(data); // "Temporary content"

// Works with binary data
const binaryData = new Uint8Array([1, 2, 3, 4, 5]);
const binaryCID = await advanced.putByCID(binaryData);
```

### Composition Patterns

The FS5Advanced API is intentionally minimal with just 4 core methods. For common workflows, compose these with regular FS5 methods:

#### Store with Path and Get CID

```typescript
// Instead of putWithCID(path, data) - use composition:
await s5.fs.put('home/file.txt', 'Content');
const cid = await advanced.pathToCID('home/file.txt');

console.log(`Stored at: home/file.txt`);
console.log(`CID: ${formatCID(cid)}`); // "bafybeif..."

// With encryption
await s5.fs.put('home/secret.txt', 'Secret data', {
  encryption: { algorithm: 'xchacha20-poly1305' }
});
const secretCid = await advanced.pathToCID('home/secret.txt');

// Can retrieve by either path or CID
const byPath = await s5.fs.get('home/secret.txt');
const byCID = await advanced.getByCID(secretCid);
console.log(byPath === byCID); // true
```

#### Get Metadata with CID

```typescript
// Instead of getMetadataWithCID(path) - use composition:
await s5.fs.put('home/data.txt', 'Content');

const metadata = await s5.fs.getMetadata('home/data.txt');
const cid = await advanced.pathToCID('home/data.txt');

console.log(metadata);
// {
//   type: 'file',
//   size: 7,
//   created: 1234567890,
//   modified: 1234567890
// }

console.log(formatCID(cid)); // "bafybeih..."
```

**Why Composition?**
- Keeps API minimal and easy to learn (4 methods vs 6)
- Makes intent explicit (store *then* extract CID)
- Reduces maintenance burden
- Still provides all functionality

### CID Utility Functions

#### formatCID(cid, encoding?)

Format a CID as a multibase-encoded string for display or transmission.

```typescript
function formatCID(
  cid: Uint8Array,
  encoding?: 'base32' | 'base58btc' | 'base64'
): string
```

**Parameters:**
- `cid: Uint8Array` - The CID to format (must be 32 bytes)
- `encoding?: string` - The encoding to use (default: 'base32')
  - `'base32'` - Base32 encoding (prefix: 'b')
  - `'base58btc'` - Base58 Bitcoin encoding (prefix: 'z')
  - `'base64'` - Base64 encoding (prefix: 'm')

**Returns:**
- `string` - The formatted CID string with multibase prefix

**Throws:**
- `Error` if CID is invalid size or encoding is unsupported

**Example:**

```typescript
const cid = await advanced.pathToCID('home/file.txt');

// Default base32
const base32 = formatCID(cid);
console.log(base32); // "bafybeig..."

// Base58btc (shorter, more compact)
const base58 = formatCID(cid, 'base58btc');
console.log(base58); // "zb2rh..."

// Base64 (URL-safe)
const base64 = formatCID(cid, 'base64');
console.log(base64); // "mAXASI..."
```

#### parseCID(cidString)

Parse a CID string back into a Uint8Array. Automatically detects the encoding format.

```typescript
function parseCID(cidString: string): Uint8Array
```

**Parameters:**
- `cidString: string` - The CID string to parse (with or without multibase prefix)

**Returns:**
- `Uint8Array` - The parsed CID (32 bytes)

**Throws:**
- `Error` if CID string is invalid or has wrong size after parsing

**Supported formats:**
- Base32 with prefix: `"bafybei..."`
- Base32 without prefix: `"afybei..."`
- Base58btc with prefix: `"zb2rh..."`
- Base58btc without prefix: `"Qm..."`
- Base64 with prefix: `"mAXASI..."`
- Base64 without prefix: `"AXASI..."`

**Example:**

```typescript
// Parse base32
const cid1 = parseCID('bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi');

// Parse base58btc
const cid2 = parseCID('zb2rhk6GMPQF8p1NMJEqvJ3XFfNBqJNfiXzJaJkPiA9kMvNaJ');

// Parse without prefix (auto-detect)
const cid3 = parseCID('afybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi');

// All return Uint8Array(32)
console.log(cid1); // Uint8Array(32) [...]
```

#### verifyCID(cid, data, crypto)

Verify that a CID matches the given data by recomputing the hash.

```typescript
async function verifyCID(
  cid: Uint8Array,
  data: Uint8Array,
  crypto: CryptoImplementation
): Promise<boolean>
```

**Parameters:**
- `cid: Uint8Array` - The CID to verify (must be 32 bytes)
- `data: Uint8Array` - The data to check
- `crypto: CryptoImplementation` - The crypto implementation to use

**Returns:**
- `Promise<boolean>` - True if CID matches data, false otherwise

**Throws:**
- `Error` if CID size is invalid

**Example:**

```typescript
import { JSCryptoImplementation } from '@julesl23/s5js/core';

const crypto = new JSCryptoImplementation();
const data = new TextEncoder().encode('Hello, World!');

// Store data and get CID
await s5.fs.put('home/data.txt', 'Hello, World!');
const cid = await advanced.pathToCID('home/data.txt');

// Verify CID matches
const isValid = await verifyCID(cid, data, crypto);
console.log(isValid); // true

// Tampered data fails verification
const tamperedData = new TextEncoder().encode('Goodbye, World!');
const isInvalid = await verifyCID(cid, tamperedData, crypto);
console.log(isInvalid); // false
```

#### cidToString(cid)

Convert a CID to a hexadecimal string for debugging or display.

```typescript
function cidToString(cid: Uint8Array): string
```

**Parameters:**
- `cid: Uint8Array` - The CID to convert (must be 32 bytes)

**Returns:**
- `string` - Hexadecimal representation of the CID

**Throws:**
- `Error` if CID is invalid size

**Example:**

```typescript
const cid = await advanced.pathToCID('home/file.txt');

const hexString = cidToString(cid);
console.log(hexString);
// "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b"

// Useful for logging and debugging
console.log(`File CID: ${hexString}`);
```

### Complete Example

Here's a comprehensive example showing the Advanced CID API workflow:

```typescript
import { S5 } from '@julesl23/s5js';
import { FS5Advanced, formatCID, parseCID, verifyCID } from '@julesl23/s5js/advanced';
import { JSCryptoImplementation } from '@julesl23/s5js/core';

// Initialize S5
const s5 = await S5.create({ initialPeers: ["wss://z2D...@s5.example.com/s5/p2p"] });
const seedPhrase = s5.generateSeedPhrase();
await s5.recoverIdentityFromSeedPhrase(seedPhrase);

// Create Advanced API
const advanced = new FS5Advanced(s5.fs);
const crypto = new JSCryptoImplementation();

// 1. Store data and get CID (composition pattern)
await s5.fs.put('home/document.txt', 'Important data');
const cid = await advanced.pathToCID('home/document.txt');
console.log(`Stored at: home/document.txt`);
console.log(`CID: ${formatCID(cid, 'base32')}`);

// 2. Verify the CID
const data = new TextEncoder().encode('Important data');
const isValid = await verifyCID(cid, data, crypto);
console.log(`CID valid: ${isValid}`); // true

// 3. Share the CID (as string)
const cidString = formatCID(cid, 'base58btc');
console.log(`Share this CID: ${cidString}`);

// 4. Recipient: parse CID and retrieve data
const receivedCID = parseCID(cidString);
const retrievedData = await advanced.getByCID(receivedCID);
console.log(`Retrieved: ${retrievedData}`); // "Important data"

// 5. Find path from CID
const foundPath = await advanced.cidToPath(receivedCID);
console.log(`Path: ${foundPath}`); // "home/document.txt"

// 6. Get metadata and CID (composition pattern)
const metadata = await s5.fs.getMetadata(foundPath);
const metaCid = await advanced.pathToCID(foundPath);
console.log(metadata);
// { type: 'file', size: 14, ... }
console.log(`CID: ${formatCID(metaCid)}`)

// 7. CID-only storage (no path)
const tempCID = await advanced.putByCID('Temporary content');
console.log(`Temp CID: ${cidToString(tempCID)}`);

// Retrieve later without knowing path
const tempData = await advanced.getByCID(tempCID);
console.log(tempData); // "Temporary content"
```

### Bundle Size

The Advanced API export is optimized for tree-shaking:

- **Advanced bundle**: 93 KB compressed (brotli)
- **Includes**: Core functionality + CID utilities
- **Tree-shakeable**: Only imported functions are included

```json
{
  "exports": {
    "./advanced": "./dist/src/exports/advanced.js"
  }
}
```

### Type Definitions

The Advanced API exports additional types for power users:

```typescript
import type {
  DirV1,
  FileRef,
  DirRef,
  DirLink,
  BlobLocation,
  HAMTShardingConfig,
  PutOptions,
  ListOptions,
  GetOptions,
  ListResult
} from '@julesl23/s5js/advanced';
```

## Next Steps

- Review the [test suite](https://github.com/julesl23/s5.js/tree/main/test/fs) for comprehensive usage examples
- Check [TypeScript definitions](https://github.com/julesl23/s5.js/blob/main/src/fs/dirv1/types.ts) for complete type information
- Explore [S5 network documentation](https://docs.sfive.net/) for deeper understanding
- See the [grant proposal](https://github.com/julesl23/s5.js/blob/main/docs/MILESTONES.md) for upcoming features

---

_This documentation covers Phases 2-6 of the Enhanced S5.js grant project. Phase 3 added automatic HAMT sharding for efficient handling of large directories. Phase 4 added the DirectoryWalker and BatchOperations utilities for recursive directory operations. Phase 5 added the media processing foundation with WASM-based image metadata extraction, Canvas fallback, browser compatibility detection, and bundle size optimization. Phase 6 added advanced media processing with thumbnail generation, progressive loading, FS5 integration, and the Advanced CID API for power users._