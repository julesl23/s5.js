# Enhanced S5.js SDK

An enhanced JavaScript/TypeScript SDK for the S5 decentralized storage network, featuring a simple path-based API for file and directory operations.

## Features

- 🚀 **Path-based API**: Simple `get()`, `put()`, `delete()`, `list()` operations
- 📁 **Directory Support**: Full directory tree management with recursive operations
- 🔄 **Cursor Pagination**: Efficient handling of large directories
- ⚡ **Directory Caching**: Read-through metadata cache with in-flight coalescing — reads sharing a path prefix fetch each ancestor once (up to 5.6× faster on multi-read pages)
- 🔐 **Built-in Encryption**: XChaCha20-Poly1305 for the files you ask it for (`put(path, data, { encryption })`). [Read what it does and does not protect](docs/API.md#security-considerations)
- 📦 **CBOR Serialization**: Deterministic encoding for cross-platform compatibility
- 🌐 **Browser & Node.js**: Works in both environments
- 🗂️ **HAMT Sharding**: Automatic directory sharding from 1,000 entries on
- 🚶 **Directory Walker**: Recursive traversal with filters and resumable cursors
- 📋 **Batch Operations**: High-level copy/delete operations with progress tracking
- 🖼️ **Media Processing**: WASM-based image metadata extraction with Canvas fallback
- 🎨 **Color Analysis**: Dominant color extraction and palette generation
- 📊 **Bundle Optimization**: Code-splitting support (~70KB brotli total)
- 📡 **Connection API**: Monitor and manage P2P connections for mobile apps
- ✍️ **Identity & Signing API**: Backend-mediated portal registration with Ed25519 signing
- 👥 **Cross-Identity Read**: Read files from another user's public directory via shared public key
- ✅ **Real S5 Portal Integration**: Fully tested with s5.vup.cx portal

## Key Components

### Core API
- **S5**: Main client class for connection and identity management
- **FS5**: File system operations with path-based API
- **S5UserIdentity**: User identity and authentication
- **Connection API**: `getConnectionStatus()`, `onConnectionChange()`, `reconnect()` for mobile apps
- **Signing API**: `getSigningPublicKey()`, `sign()`, `setPortalAuth()` for backend-mediated registration
- **Cross-Identity Access**: `getPublicDirectoryKey()` and `readFromPublicDirectory()` for multi-user public data sharing; `getPublicDirectoryKeyFrom()` for resolving sub-directory registry pubkeys under another user's tree (enables live subscriptions via `registryListen`)

### Utility Classes
- **DirectoryWalker**: Recursive directory traversal with cursor support
- **BatchOperations**: High-level copy/delete operations with progress tracking

### Media Processing
- **MediaProcessor**: Unified image metadata extraction with WASM/Canvas
- **BrowserCompat**: Browser capability detection and strategy selection
- **CanvasMetadataExtractor**: Fallback image processing using Canvas API

See the [API Documentation](https://github.com/julesl23/s5.js/blob/main/docs/API.md) for detailed usage examples.

## Installation

Install the enhanced S5.js SDK with npm:

```bash
npm install @julesl23/s5js
```

**Prerequisites:**

- **Node.js** v20+ (for Node.js environments)
- Modern browser with ES2022 support (for browser environments)

**For development:**

```bash
# Clone the repository
git clone https://github.com/s5-dev/s5.js
cd s5.js

# Install dependencies
npm install

# Build the project
npm run build

# Run tests
npm test
```

## Quick Start

```typescript
import { S5 } from "@julesl23/s5js";

// Create S5 instance and connect to real S5 portal
const s5 = await S5.create({
  initialPeers: [
    "wss://z2DWuPbL5pweybXnEB618pMnV58ECj2VPDNfVGm3tFqBvjF@s5.ninja/s5/p2p",
  ],
});

// Generate a new seed phrase (save this securely!)
const seedPhrase = s5.generateSeedPhrase();
console.log("Your seed phrase:", seedPhrase);

// Or recover from existing seed phrase
// const seedPhrase = "your saved twelve word seed phrase here";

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

### Advanced Usage

```typescript
import { DirectoryWalker, BatchOperations, MediaProcessor } from "@julesl23/s5js";

// Recursive directory traversal
const walker = new DirectoryWalker(s5.fs, "home");
for await (const entry of walker.walk({ maxDepth: 3 })) {
  console.log(`${entry.path} (${entry.type})`);
}

// Batch operations with progress
const batch = new BatchOperations(s5.fs);
const result = await batch.copyDirectory("home/source", "home/backup", {
  onProgress: (progress) => {
    console.log(`Copied ${progress.processed} items...`);
  }
});
console.log(`Completed: ${result.success} success, ${result.failed} failed`);

// Media processing - extract image metadata
await MediaProcessor.initialize();
const imageBlob = await fetch('/path/to/image.jpg').then(r => r.blob());
const metadata = await MediaProcessor.extractMetadata(imageBlob);
console.log(`Image: ${metadata.width}x${metadata.height} ${metadata.format}`);
console.log(`Dominant colors:`, metadata.dominantColors);
```

### Connection Management (Mobile Apps)

```typescript
import { S5, ConnectionStatus } from "@julesl23/s5js";

const s5 = await S5.create({ initialPeers: [...] });

// Check current connection status
const status = s5.getConnectionStatus();
console.log(status); // 'connected' | 'connecting' | 'disconnected'

// Subscribe to connection changes
const unsubscribe = s5.onConnectionChange((status) => {
  if (status === 'disconnected') {
    showOfflineIndicator();
  } else if (status === 'connected') {
    hideOfflineIndicator();
  }
});

// Handle app returning to foreground
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    if (s5.getConnectionStatus() === 'disconnected') {
      try {
        await s5.reconnect();
        console.log('Reconnected successfully');
      } catch (error) {
        console.error('Reconnection failed:', error.message);
      }
    }
  }
});

// Cleanup when done
unsubscribe();
```

### Cross-Identity Public Directory Access

Read files and discover registry keys under another user's public directory tree without needing their identity:

```typescript
// === Operator (one-time setup) ===
// Write data to a directory
await operatorFs.put("home/storefront/catalogue.json", catalogueData);

// Extract the directory's public key and share it with viewers
const pubKey = await operatorFs.getPublicDirectoryKey("home/storefront");

// === Viewer (reading files — no identity needed) ===
const viewerFs = new FS5(api); // No identity required
const data = await viewerFs.readFromPublicDirectory(pubKey, "catalogue.json");
if (data) {
  const catalogue = JSON.parse(new TextDecoder().decode(data));
}

// Returns undefined for files the directory does not hold, encrypted files, or invalid keys.
// A file the directory DOES hold whose content cannot be fetched throws a typed
// S5DirectoryLoadError (beta.57): retryable 'blob-unavailable', or 'blob-not-found' when every
// portal answered authoritatively that it does not store it.
const missing = await viewerFs.readFromPublicDirectory(pubKey, "nonexistent.txt");
// missing === undefined

// === Viewer (resolving a sub-directory's pubkey for live subscriptions) ===
// Get the 32-byte Ed25519 registry pubkey for any directory under the shared key
const newsPk = await viewerFs.getPublicDirectoryKeyFrom(pubKey, "news");
if (newsPk) {
  // Pass to registryListen() for push updates — no polling
  for await (const entry of api.registryListen(newsPk)) {
    refreshNewsFeed(entry);
  }
}

// Empty subpath returns the input key unchanged (pass-through)
const root = await viewerFs.getPublicDirectoryKeyFrom(pubKey, "");
// root === pubKey (byte-for-byte)
```

### Storage on the User's Own Sia Account (experimental)

`@julesl23/s5js/indexd` stores files in the user's own Sia storage account, without a portal, S5 peers or a server of yours. The file system is the same.

```bash
npm install @julesl23/s5js@indexd @siafoundation/sia-storage@0.2.0
```

```typescript
import { S5Indexd } from '@julesl23/s5js/indexd';

const result = await S5Indexd.connect({
  seedPhrase,
  app: { id: APP_ID, name: 'Notes', description: 'Your notes', serviceUrl: 'https://notes.example' }, // id: once, from generateAppId()
});
const s5 = result.status === 'connected' ? result.s5 : await result.approved(); // first time: show result.approvalUrl

await s5.fs.put('home/a.txt', 'hello'); // saved on this device, also offline
await s5.flush();                       // uploaded
```

**`put` resolves when the change is on the device, not when it is uploaded.** The upload follows by itself: 15 seconds after the last change, at once when the user leaves the app,
and every 5 minutes while changes keep coming. Closing the page before that makes the browser ask first. Each upload sends about 70 MiB or more, however little has changed.
Read [what that means for your app](./docs/API.md#indexd-backend-experimental) first: what can be lost, what it costs, and what to tell the user.
Tried out on sia.storage with Chrome and Node, not with Safari or phones. Node.js on Linux needs glibc 2.38 or newer.

### Debugging

Enable debug output using the standard `DEBUG` environment variable:

```bash
# All S5.js debug output
DEBUG=s5js:* node app.js

# Specific categories only
DEBUG=s5js:registry,s5js:fs5 node app.js

# Everything except verbose CBOR logs
DEBUG=s5js:*,-s5js:cbor node app.js
```

Available debug namespaces:
- `s5js:node` - Node initialization
- `s5js:registry` - Registry operations
- `s5js:api` - API operations
- `s5js:fs5` - File system operations
- `s5js:upload` - Blob uploads
- `s5js:download` - Blob downloads
- `s5js:cache` - Blob caching
- `s5js:cbor` - CBOR serialization
- `s5js:batch` - Batch operations
- `s5js:walker` - Directory walker

In browser, set `localStorage.debug = 's5js:*'` before loading.

## Testing with Real S5 Portal

The enhanced S5.js has been successfully integrated with real S5 portal infrastructure. To test:

### 1. Fresh Identity Test (Recommended)

This test creates a new identity and verifies all functionality:

```bash
node test/integration/test-fresh-s5.js
```

Expected output: 100% success rate (9/9 tests passing)

### 2. Full Integration Test

Comprehensive test of all features:

```bash
node test/integration/test-s5-full-integration.js
```

### 3. Direct Portal API Test

Tests direct portal communication:

```bash
node test/integration/test-portal-direct.js
```

### 4. Batch Operations Test

Tests BatchOperations (copy/delete) with real S5 portal:

```bash
node test/integration/test-batch-real.js
```

This test validates:
- Copy directory with progress tracking
- Delete directory with progress tracking
- Error handling modes
- Metadata preservation

### 5. Media Extensions Test (Phase 6.3)

Tests FS5 media integration (putImage, getThumbnail, getImageMetadata, createImageGallery) with real S5 instance:

```bash
node test/integration/test-media-real.js
```

This test validates:
- Image upload with automatic thumbnail generation
- Metadata extraction (format, dimensions)
- Thumbnail retrieval (pre-generated and on-demand)
- Gallery creation with manifest.json
- Directory integration with media operations
- Path-based API (no CID exposure)

Expected output: 10/10 tests passing

### Important Notes

- **Use Fresh Identities**: The new deterministic key derivation system requires fresh identities. Old accounts created with the previous system won't work.
- **Portal URL**: Use `https://s5.vup.cx` which has the updated API. Other portals may not have the required updates.
- **Path Requirements**: All paths must start with either `home/` or `archive/`
- **Folders with 1,000 or more entries**: every release up to and including beta.57 loses data in them (keys of
  encrypted files, subfolders, saves). Fixed in beta.58. Update **every** program that writes, and pin the exact
  version. See [Folders damaged by earlier releases](https://github.com/julesl23/s5.js/blob/main/docs/API.md#folders-damaged-by-earlier-releases)
- **Copies and thumbnails of encrypted files**: beta.57 and earlier stored them unencrypted (`copyDirectory`, `putImage`,
  `getThumbnail`). Since beta.58 they are encrypted. Replacing an old one does not remove it from the portal. See
  [Readable copies and thumbnails](https://github.com/julesl23/s5.js/blob/main/docs/API.md#readable-copies-and-thumbnails-from-earlier-releases)
- **Files over 32 MiB**: portals refuse them in one upload. Use `fs.uploadFileEncrypted(file)` (beta.59); see
  [Large encrypted files](https://github.com/julesl23/s5.js/blob/main/docs/API.md#large-encrypted-files-beta59)
- **Your own encryption keys**: never use one twice, neither for two files nor for two saves of one file. Leave `key` out,
  and the library makes a new one for every save. See [Encryption Key Storage](https://github.com/julesl23/s5.js/blob/main/docs/API.md#encryption-key-storage)
- **File names cut in the middle of an emoji** (`title.slice(0, 16)`) are refused for new files and folders since beta.58.
  See [Path Resolution](https://github.com/julesl23/s5.js/blob/main/docs/API.md#path-resolution)
- **Node.js with beta.57 or earlier**: reading certain text files, for example one that begins with "z", can end
  the process if `npm ls cbor-extract` shows 2.2.0. Until you update: `npm update cbor-extract`, or start Node with
  `CBOR_NATIVE_ACCELERATION_DISABLED=true`

## Performance Benchmarks

The enhanced S5.js includes comprehensive performance benchmarks to verify HAMT efficiency and scaling behaviour.

### Running Benchmarks

#### Local Mock Benchmarks (Fast)

Test HAMT performance with mock S5 API:

```bash
# Basic HAMT verification
node test/mocked/integration/test-hamt-local-simple.js

# Comprehensive scaling test (up to 100K entries)
node test/mocked/integration/test-hamt-mock-comprehensive.js
```

#### Real Portal Benchmarks (Network)

Test with actual S5 portal (requires internet connection):

```bash
# Minimal real portal test
node test/integration/test-hamt-real-minimal.js

# HAMT activation threshold test
node test/integration/test-hamt-activation-real.js

# Full portal performance analysis
node test/integration/test-hamt-real-portal.js
```

### Benchmark Results

See [BENCHMARKS.md](https://github.com/julesl23/s5.js/blob/main/docs/BENCHMARKS.md) for detailed performance analysis showing:
- HAMT activation at exactly 1000 entries
- O(log n) scaling verified up to 100K+ entries
- ~800ms per operation on real S5 network
- Memory usage of ~650 bytes per entry

For production deployments, these benchmarks confirm the implementation is ready for large-scale directory operations.

## Bundle Size & Code Splitting

The library supports multiple import strategies to optimize bundle size:

```javascript
// Full bundle (~93 KB brotli)
import { S5, MediaProcessor } from "@julesl23/s5js";

// Core only - no media features (~92 KB brotli)
import { S5, FS5 } from "@julesl23/s5js/core";

// Media only - for lazy loading (~10 KB brotli)
import { MediaProcessor } from "@julesl23/s5js/media";

// Advanced CID API - for power users (~93 KB brotli)
import { FS5Advanced, formatCID, parseCID } from "@julesl23/s5js/advanced";

// Storage on the user's own Sia account - experimental, needs the Sia SDK
import { S5Indexd } from "@julesl23/s5js/indexd";

// Dynamic import for code-splitting
const { MediaProcessor } = await import("@julesl23/s5js/media");
```

Monitor bundle sizes with:
```bash
npm run analyze-bundle
```

## Advanced CID API

For power users who need direct access to Content Identifiers (CIDs), the Advanced API provides content-addressed storage capabilities without affecting the simplicity of the path-based API.

### When to Use

**Use the Advanced API if you:**
- Need to reference content by its cryptographic hash
- Are building content-addressed storage applications
- Require deduplication or content verification
- Work with distributed systems that use CIDs

**Use the Path-based API if you:**
- Need simple file storage (most use cases)
- Prefer traditional file system operations
- Want paths to be more meaningful than hashes

### Quick Example

```typescript
import { S5 } from "@julesl23/s5js";
import { FS5Advanced, formatCID, parseCID } from "@julesl23/s5js/advanced";

// Setup
const s5 = await S5.create({
  initialPeers: [
    // the address of an S5 node, for example the one of your portal
    "wss://z2D...@s5.example.com/s5/p2p"
  ]
});
await s5.recoverIdentityFromSeedPhrase(seedPhrase);
const advanced = new FS5Advanced(s5.fs);

// Store data and get CID
await s5.fs.put('home/document.txt', 'Important data');
const cid = await advanced.pathToCID('home/document.txt');
console.log(`CID: ${formatCID(cid, 'base32')}`);

// Share the CID string
const cidString = formatCID(cid, 'base58btc');

// Recipient: retrieve by CID alone
const receivedCID = parseCID(cidString);
const data = await advanced.getByCID(receivedCID);
console.log(data); // "Important data"

// Find path from CID
const path = await advanced.cidToPath(receivedCID);
console.log(path); // "home/document.txt"
```

### Available Methods

**FS5Advanced Class (4 essential methods):**
- `pathToCID(path)` - Extract CID from file/directory path
- `cidToPath(cid)` - Find path for a given CID
- `getByCID(cid)` - Retrieve data by CID directly
- `putByCID(data)` - Store content-only and return CID

**Composition Pattern:**
- For path + CID: Use `fs.put(path, data)` then `advanced.pathToCID(path)`
- For metadata + CID: Use `fs.getMetadata(path)` then `advanced.pathToCID(path)`

**CID Utilities:**
- `formatCID(cid, encoding?)` - Format CID as multibase string
- `parseCID(cidString)` - Parse CID from string
- `verifyCID(cid, data, crypto)` - Verify CID matches data
- `cidToString(cid)` - Convert to hex string

See the [Advanced API Documentation](https://github.com/julesl23/s5.js/blob/main/docs/API.md#advanced-cid-api) for complete details.

## Encryption

Enhanced S5.js can encrypt the files you ask it for, with XChaCha20-Poly1305. **Read [what it does not protect](#security-considerations) before you rely on it.**

### Basic Encryption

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

```typescript
// Use your own 32-byte encryption key: a new one for every file and every save
const myKey = new Uint8Array(32);
crypto.getRandomValues(myKey);

await s5.fs.put("home/private/document.txt", "Secret content", {
  encryption: {
    algorithm: "xchacha20-poly1305",
    key: myKey, // Use specific key
  },
});

// Decryption uses key from metadata automatically
const content = await s5.fs.get("home/private/document.txt");
```

### Features

- **Algorithm**: XChaCha20-Poly1305 (AEAD cipher)
- **Key Size**: 256-bit (32 bytes)
- **Chunk-based**: Large files encrypted in 256 KiB chunks
- **Transparent**: Automatic encryption/decryption
- **Secure**: Each chunk uses unique nonce

### Security Considerations

⚠️ **Important**: A file's encryption key is stored in its folder, and folders are not encrypted (only the root folder is). So:

- Whoever has a folder's address, or its stored content, as a portal does, finds the keys of its files there and can read them.
- The names, sizes and dates of files are not encrypted.
- **If a portal must not be able to read a file**, encrypt it in your app before `put`, and keep that key out of S5.

What it does give: someone who has only the stored file, and not its folder, cannot read it, and your app needs no key management of its own.

For complete encryption documentation, examples, and security best practices, see the [Encryption section in API.md](https://github.com/julesl23/s5.js/blob/main/docs/API.md#encryption).

## Documentation

- [API Documentation](https://github.com/julesl23/s5.js/blob/main/docs/API.md) - Complete API reference with examples
- [Implementation Status](./docs/IMPLEMENTATION.md) - Development progress tracking
- [Milestones](./docs/MILESTONES.md) - Grant milestone tracking
- [Benchmarks](https://github.com/julesl23/s5.js/blob/main/docs/BENCHMARKS.md) - Performance analysis and results

## Development

This is an enhanced version of s5.js being developed under an 8-month grant from the Sia Foundation. The project implements a new format using:

- **New Format**: CBOR serialization with DirV1 specification (replaces MessagePack)
- **Path-based API**: Simple file operations with familiar syntax
- **HAMT sharding**: Automatic directory sharding for efficient large directory support
- **Directory utilities**: Recursive operations with progress tracking and error handling
- **Deterministic Key Derivation**: Subdirectory keys derived from parent keys
- **Real Portal Integration**: Successfully tested with s5.vup.cx

**Note**: This is a clean implementation that does NOT maintain backward compatibility with old S5 data formats.

### Building

```bash
npm run build     # Compile TypeScript
npm run dev       # Watch mode
npm run test      # Run tests
```

### Development Commands

```bash
npm run build       # Compile TypeScript to JavaScript
npm run dev         # Watch mode for development
npm run type-check  # Run TypeScript type checking
```

### Testing

```bash
npm run test        # Run real implementation tests only
npm run test:run    # Run tests once
npm run test:mocked # Run mock-based tests
npm run test:all    # Run all tests (real + mocked)
npm run test:ui     # Run tests with UI
npm run test:coverage # Generate coverage report

# Run specific test suites
npm run test:run test/fs/cid-utils.test.ts test/fs/fs5-advanced.test.ts  # Advanced CID API unit tests (74 tests)
```

### Test Organization

- **`test/`** - Real implementation tests using actual S5.js functionality
  - Run with `npm test` (30+ test files, 284+ tests)
  - Tests core functionality without mocks

- **`test/mocked/`** - Mock-based unit and performance tests
  - Run with `npm run test:mocked` (15 test files)
  - Includes HAMT performance benchmarks and isolated component tests
  - `test/mocked/integration/` - Mock-based integration and performance tests

- **`test/integration/`** - Real S5 integration tests with actual network connections
  - Tests that connect to real S5 portals (e.g., s5.vup.cx)
  - Use real seed phrases and portal registration

### Running Real S5 Portal Integration Tests

For comprehensive testing with real S5 infrastructure, use the standalone integration test scripts:

```bash
# Build the project first
npm run build

# Run Advanced CID API integration tests with real S5 portal
node test/integration/test-advanced-cid-real.js
```

**Note:** These tests:
- Connect to real S5 portals (default: https://s5.vup.cx)
- Use actual registry operations with 5+ second propagation delays
- Run sequentially to avoid registry conflicts
- Generate temporary test files (auto-cleaned)
- Take ~2 minutes to complete (18 tests)

## Media Processing Tests & Demos

### Phase 5 Media Processing Foundation

The media processing implementation includes comprehensive demos and tests. All Phase 5 deliverables are complete with 100% test coverage.

#### Quick Start - Run All Demos

```bash
# Build the project first
npm run build

# Run all Node.js demos
node demos/media/benchmark-media.js         # Performance benchmarking
node demos/media/demo-pipeline.js           # Pipeline initialization
node demos/media/demo-metadata.js           # Metadata extraction
node demos/media/test-media-integration.js  # Integration tests (Node.js)

# Run browser tests (all 20 tests pass in browser)
./demos/media/run-browser-tests.sh          # Linux/Mac
# Windows: npx http-server -p 8080, then open http://localhost:8080/demos/media/browser-tests.html

# View code-splitting demo (requires HTTP server)
# Linux/Mac: ./demos/media/run-browser-tests.sh (uses port 8081)
# Windows: npx http-server -p 8081, then open http://localhost:8081/demos/media/demo-splitting-simple.html
```

#### ⚙️ Platform-Specific Notes

**Node.js Test Expectations:**

When running `node demos/media/test-media-integration.js`:
- ✅ **Expected: 17/20 tests pass (85%)**
- ❌ 3 tests fail due to Node.js platform limitations (NOT bugs):
  1. "WASM Module Loading" - Canvas is 42x faster in Node.js, WASM not loaded (correct)
  2. "Process Real JPEG Image - Width" - Node.js lacks full Canvas API for dimensions (works in browser)
  3. "Dominant Color Extraction" - Node.js can't access pixel data (works in browser)

**Browser Test Expectations:**
- ✅ **All 20/20 tests pass (100%)**

**Windows Users:**

The bash script `./demos/media/run-browser-tests.sh` won't work in Windows CMD. Use one of these alternatives:

```cmd
# Option 1: Using npx (recommended - no Python needed)
npx http-server -p 8080

# Option 2: Using Python (if installed)
python -m http.server 8080

# Then open in browser:
http://localhost:8080/demos/media/browser-tests.html
```

**Linux/Mac Users:**

```bash
# Use the provided script
./demos/media/run-browser-tests.sh

# Automatically opens: http://localhost:8081/demos/media/browser-tests.html
```

#### 🧪 Browser Tests - All 20 Tests Passing

**Expected Results:**
- ✅ 20/20 tests pass in browser (100%)
- ✅ Full WASM functionality
- ✅ Real dimensions, color extraction, all features working

**Tests Include**:
1. MediaProcessor initialization
2. Browser capability detection
3. Strategy selection (wasm-worker, canvas-main, etc.)
4. PNG/JPEG/GIF/BMP/WebP metadata extraction
5. Dominant color extraction
6. Transparency detection
7. Aspect ratio calculation
8. Processing time tracking
9. Speed classification (fast/normal/slow)
10. WASM to Canvas fallback
11. Invalid image handling
12. Timeout support
13. Orientation detection
14. Concurrent extractions
15. WASM module validation
16. Multiple format support

**Evidence Column**: Each test shows verification data proving it passes

#### 📊 Performance Benchmarking

**Run**: `node demos/media/benchmark-media.js`

**Output**:
- Processes test images with WASM and Canvas strategies
- Generates performance comparison table
- Saves baseline metrics to `baseline-performance.json`
- Shows processing times, memory usage, success rates

**Expected Results**:
- Canvas faster in Node.js (175x faster due to no Web Workers)
- WASM initialization: ~83ms first image, <1ms subsequent
- Canvas: consistent 0.03-0.31ms
- Strategy adapts to environment (canvas-main for Node.js)

#### 🔧 Pipeline Setup Demo

**Run**: `node demos/media/demo-pipeline.js`

**Demonstrates**:
- Environment capability detection
- Smart strategy selection based on capabilities
- WASM module initialization with progress tracking
- Memory management and cleanup
- Fallback handling scenarios

**Key Features**:
- Shows decision tree for strategy selection
- ASCII pipeline flow diagram
- Real-time progress tracking
- Memory delta measurements

#### 🎨 Metadata Extraction

**Run**: `node demos/media/demo-metadata.js`

**Processes**:
- All image formats (PNG, JPEG, GIF, BMP, WebP)
- Magic byte format detection
- Processing speed classification
- Generates HTML report at `metadata-report.html`

**Note**: In Node.js, dimensions show 0x0 (expected limitation). Works fully in browser.

#### 📦 Code-Splitting Demo

**Prerequisites**: Requires HTTP server

**Windows:**
```cmd
npx http-server -p 8081
# Then open: http://localhost:8081/demos/media/demo-splitting-simple.html
```

**Linux/Mac:**
```bash
./demos/media/run-browser-tests.sh
# Then open: http://localhost:8081/demos/media/demo-splitting-simple.html
```

**Shows**:
- Core bundle: 195 KB (-27% from full)
- Media bundle: 79 KB (loaded on-demand)
- Real image processing with loaded modules
- Bundle size comparison table
- Live implementation examples

#### Expected Test Results

**Browser Environment (Full Support)**:
- ✅ 20/20 tests passing
- ✅ Real image dimensions extracted
- ✅ Dominant colors working
- ✅ WASM module loads
- ✅ Web Workers available
- ✅ Strategy: wasm-worker

**Node.js Environment (Limited Canvas)**:
- ✅ 16-19/20 tests passing (expected)
- ⚠️ Dimensions show 0x0 for some formats (no full Canvas API)
- ⚠️ No color extraction (needs pixel access)
- ✅ Format detection works
- ✅ Falls back to canvas-main strategy
- ✅ All operations < 50ms (fast)

### Why These Results Are Expected

1. **Node.js Limitations**: No Web Workers, limited Canvas API, so it uses fallbacks
2. **Browser Full Support**: All features work with real Canvas and WASM
3. **Adaptive Strategy**: System detects capabilities and chooses optimal path
4. **Performance**: Canvas faster in Node.js, WASM better for larger images in browser

### Media Processing API Usage

```javascript
import { MediaProcessor } from '@julesl23/s5js/media';

// Initialize (automatic in browser)
await MediaProcessor.initialize();

// Extract metadata
const blob = new Blob([imageData], { type: 'image/png' });
const metadata = await MediaProcessor.extractMetadata(blob);

console.log(`Image: ${metadata.width}x${metadata.height}`);
console.log(`Format: ${metadata.format}`);
console.log(`Processing: ${metadata.processingTime}ms`);
```

### Test Server

For integration testing with mock S5 services:

```bash
node test/mocked/integration/test-server.js  # Start mock server on port 3000
```

See [test-server-README.md](./test-server-README.md) for details.

## Project Architecture

### Technology Stack

- **Language**: TypeScript (ES2022 target, ESNext modules)
- **Runtime**: Dual-targeted for Browser and Node.js
- **Test Framework**: Vitest with global test functions
- **Crypto**: @noble libraries for cryptographic operations
- **Storage**: IndexedDB (browser) and memory-level (Node.js)
- **Serialization**: CBOR via cbor-x
- **Networking**: WebSocket-based P2P connections

### Module Structure

- `src/api/` - Core S5 API interfaces and crypto implementations
- `src/fs/` - File system operations (FS5 implementation)
  - `dirv1/` - CBOR-based directory format implementation
  - `hamt/` - Hash Array Mapped Trie for large directories
  - `utils/` - Directory walker and batch operations
- `src/media/` - Media processing and metadata extraction
  - `wasm/` - WebAssembly module wrapper for image processing
  - `fallback/` - Canvas-based fallback implementation
  - `compat/` - Browser compatibility detection
- `src/identity/` - User identity and authentication
- `src/node/` - P2P networking and registry operations
- `src/kv/` - Key-value storage abstractions
- `src/encryption/` - Encryption utilities
- `src/identifier/` - Content identifiers and multibase encoding
- `src/util/` - Utility functions
- `src/exports/` - Modular export paths for code-splitting

## Project Status

- ✅ Month 1: Project Setup - Complete
- ✅ Month 2: Path Helpers v0.1 - Complete
- ✅ Month 3: Path-cascade Optimization & HAMT - Complete
- ✅ Month 4: Directory Utilities - Complete
- ✅ Month 5: Media Processing Foundation - Complete
- ✅ Month 6: Advanced Media Processing - Complete
- ✅ **S5 Portal Integration** - Complete (100% test success rate)
- ✅ **Phase 6.5**: Advanced CID API - Complete (74 tests passing)
- ✅ Month 7: Testing & Performance - Substantially Complete (~85%)
- 🚧 Month 8: Documentation & Upstream Integration - In Progress (~40%)

See [MILESTONES.md](./docs/MILESTONES.md) for detailed progress.

## Grant Milestone 5 Deliverables

**Milestone 5** (Advanced Media Processing) has been completed and validated. All grant requirements have been met and exceeded:

### Requirements Met ✅

1. **Thumbnail Generation** ✅
   - JPEG, PNG, and WebP format support
   - Smart cropping with face/object detection
   - Size constraints: All thumbnails ≤64 KB (average: 29.5 KB)
   - 21 dedicated tests passing

2. **Progressive Rendering** ✅
   - Three strategies implemented: Blur, Scan Lines, Interlaced
   - Browser compatibility with graceful fallbacks
   - Visual demo validated in Chrome, Edge, and Firefox
   - 27 dedicated tests passing

3. **Browser Compatibility Matrix** ✅
   - Tested: Chrome 90+, Firefox 88+, Edge 90+, Node.js 20+
   - 10 capability detection features (Canvas, WebP, WASM, etc.)
   - Graceful fallback system implemented
   - 31 browser compatibility tests passing

4. **Bundle Size Optimization** ✅
   - **Requirement**: ≤700 KB (compressed)
   - **Achieved**: 60.09 KB (brotli) - **10x under budget**
   - Modular exports for code-splitting: `s5`, `s5/core`, `s5/media`, `s5/advanced`

### Documentation & Validation

For complete evidence and testing instructions, see:

- **[MILESTONE5_EVIDENCE.md](./docs/MILESTONE5_EVIDENCE.md)** - Comprehensive evidence document with:
  - Detailed proof of all requirements met
  - Test results (437 tests passing, 225+ media-specific)
  - Browser compatibility matrix
  - Performance metrics and bundle analysis
  - Integration test results on real S5 network

- **[MILESTONE5_TESTING_GUIDE.md](./docs/MILESTONE5_TESTING_GUIDE.md)** - Step-by-step validation guide with:
  - How to run unit tests (`npm run test:run`)
  - How to run integration test (`node test/integration/test-media-real.js`)
  - How to launch browser demo (`./test/browser/run-demo.sh`)
  - Bundle size verification steps
  - Troubleshooting guide

### Quick Validation

```bash
# 1. Run unit tests (437 tests)
npm run test:run

# 2. Run integration test with real S5 network
npm run build
node test/integration/test-media-real.js

# 3. Launch progressive rendering browser demo
./test/browser/run-demo.sh

# 4. Verify bundle size
npm run build
brotli -f -k dist/src/index.js
du -h dist/src/index.js.br  # Should show ~93 KB
```

**Status**: All Milestone 5 deliverables complete and ready for review.

### Completed Phases ✅

- **Phase 1**: Core Infrastructure (CBOR, DirV1 types)
- **Phase 2**: Path-Based API (get, put, delete, list, getMetadata)
- **Phase 3**: HAMT Integration (auto-sharding at 1000+ entries)
- **Phase 4**: Directory Utilities (walker, batch operations)
- **Phase 5**: Media Processing Foundation (WASM + Canvas with browser detection)
- **Phase 6**: Advanced Media Processing (thumbnail generation, progressive loading, FS5 integration, bundle optimization)
- **Phase 6.5**: Advanced CID API (74 tests passing, `s5/advanced` export)
- **Phase 7**: Testing & Performance (280+ tests, benchmarks complete)

### Remaining Work ⏳

- **Phase 8**: Documentation & Upstream Integration
  - Community outreach (blog post, forum announcements)
  - Upstream PR to s5-dev/s5.js
  - Optional: Firefox/Safari browser testing

## Performance

The implementation has been benchmarked to ensure efficient operation:

- **HAMT activation**: Automatic at 1000+ entries
- **Scaling**: O(log n) performance verified up to 100K+ entries
- **Memory usage**: ~650 bytes per directory entry
- **Network latency**: ~800ms per operation on real S5 network

See [BENCHMARKS.md](https://github.com/julesl23/s5.js/blob/main/docs/BENCHMARKS.md) for detailed results.

## Testing & Integration

- For S5 portal testing, see the test files mentioned above
- For integration testing with external services, see [test-server-README.md](./test/integration/test-server-README.md)

## Troubleshooting

### "Invalid base length" errors

- Solution: Use a fresh seed phrase. Old accounts have incompatible key structures.

### Directory not found errors

- Solution: Ensure you call `ensureIdentityInitialized()` after portal registration
- All paths must start with `home/` or `archive/`

### Portal connection issues

- Use `https://s5.vup.cx` which has the updated API
- Ensure you have Node.js v20+ for proper crypto support

## Important Notes

- **Format**: Uses new CBOR/DirV1 format - NOT compatible with old S5 data
- **Paths**: Must start with `home/` or `archive/`
- **Portal**: Use `https://s5.vup.cx` for testing (has updated API)
- **Identity**: Requires fresh seed phrases (old accounts incompatible)

## Contributing

This project is being developed under a Sia Foundation grant. For contributions or issues, please refer to the [grant proposal](./docs/grant/Sia-Standard-Grant-Enhanced-s5js.md).

## License

Licensed under either of:

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE) or http://www.apache.org/licenses/LICENSE-2.0)
- MIT license ([LICENSE-MIT](LICENSE-MIT) or http://opensource.org/licenses/MIT)

at your option.

### Contribution

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in the work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any additional terms or conditions.

---

*This is an enhanced version of s5.js being developed under an 8-month grant from the Sia Foundation. The project implements a new format using CBOR serialization with the DirV1 specification.*