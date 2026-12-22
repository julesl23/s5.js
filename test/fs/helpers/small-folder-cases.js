// Small folders whose stored bytes must never change. Plain JavaScript on purpose: the reference
// bytes in golden-small.test.ts were produced by running this very file against the published
// 0.9.0-beta.57 package.
const bytes = (n, fill) => new Uint8Array(n).fill(fill);
const link = (fill) => ({ type: "mutable_registry_ed25519", publicKey: bytes(32, fill) });
export const SMALL_FOLDERS = {
  empty: { magic: "S5.pro", header: {}, dirs: new Map(), files: new Map() },
  root: {
    magic: "S5.pro",
    header: {},
    dirs: new Map([["home", { link: link(1), ts_seconds: 1700000000 }], ["archive", { link: link(2), ts_seconds: 1700000001 }]]),
    files: new Map(),
  },
  everyField: {
    magic: "S5.pro",
    header: {},
    dirs: new Map([
      ["fixed", { link: { type: "fixed_hash_blake3", hash: bytes(32, 3) } }],
      ["nanos", { link: link(4), ts_seconds: 1700000002, ts_nanos: 123456789 }],
    ]),
    files: new Map([
      ["plain.txt", { hash: bytes(32, 5), size: 15, media_type: "text/plain", timestamp: 1700000003 }],
      ["bare", { hash: bytes(32, 6), size: 0 }],
      ["big.bin", { hash: bytes(32, 7), size: 5000000000, media_type: "application/octet-stream", timestamp: 1700000004, timestamp_subsec_nanos: 5 }],
      ["bigint.bin", { hash: bytes(32, 8), size: 9007199254740993n }],
      ["secret.txt", {
        hash: bytes(32, 9), size: 15, media_type: "text/plain", timestamp: 1700000005,
        extra: new Map([["encryption", { algorithm: "xchacha20-poly1305", key: Array.from(bytes(32, 200)), plaintextHash: Array.from(bytes(32, 201)) }]]),
      }],
      ["old.txt", {
        hash: bytes(32, 10), size: 1, timestamp: 1700000006,
        locations: [{ type: "http", url: "https://s5.example.com/x" }, { type: "multihash_blake3", hash: bytes(32, 11) }],
        prev: { hash: bytes(32, 12), size: 2, timestamp: 1600000000 },
      }],
    ]),
  },
  names: {
    magic: "S5.pro",
    header: {},
    dirs: new Map([["Übung", { link: link(13), ts_seconds: 1 }], ["a b", { link: link(14), ts_seconds: 2 }], ["what?", { link: link(15), ts_seconds: 3 }]]),
    files: new Map(["z.txt", "ä.txt", "A.txt", "a.txt", "文件.txt", "10", "9"].map((n, i) => [n, { hash: bytes(32, 20 + i), size: i, media_type: "text/plain", timestamp: 1700000100 + i }])),
  },
};
