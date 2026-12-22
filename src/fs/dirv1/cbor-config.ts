// Not from 'cbor-x': in Node that adds a decoder written in C++, which does not check the lengths it
// is given. `get` tries every text file as CBOR, and a text that began with "z" ended the process.
import { Encoder } from 'cbor-x/encode';

// Settings for the same bytes every time
const encoder = new Encoder({
  mapsAsObjects: false,
  useRecords: false,
  variableMapSize: false,
  useFloat32: 0,
  tagUint8Array: false,
  pack: false,
  sequential: true,
  structuredClone: false,
  maxSharedStructures: 0,
  structures: [],
  saveStructures: () => false,
  bundleStrings: false
});

// Helper to preprocess values before encoding
function preprocessValue(value: any): any {
  if (Array.isArray(value)) {
    return value.map(item => preprocessValue(item));
  }
  
  // Convert plain objects to Maps for consistent encoding
  if (value && typeof value === 'object' && value.constructor === Object) {
    const entries = Object.entries(value).sort((a, b) => a[0].localeCompare(b[0]));
    return new Map(entries);
  }
  
  // Handle Maps - keep them as-is to preserve insertion order
  if (value instanceof Map) {
    // For Maps, CBOR will encode them with their natural order
    // We don't sort them to preserve insertion order
    return value;
  }
  
  // Handle large integers - ensure they stay as bigints
  if (typeof value === 'number' && value > Number.MAX_SAFE_INTEGER) {
    return BigInt(value);
  }
  
  return value;
}

// Main encoding function
export function encodeS5(value: any): Uint8Array {
  const processed = preprocessValue(value);
  const result = encoder.encode(processed);
  // Ensure we return a Uint8Array, not a Buffer
  return new Uint8Array(result);
}

// Helper to postprocess decoded values
function postprocessValue(value: any): any {
  // Keep Maps as Maps - don't convert to objects
  if (value instanceof Map) {
    // Process Map values recursively but keep the Map structure
    const processedMap = new Map();
    for (const [k, v] of value) {
      processedMap.set(k, postprocessValue(v));
    }
    return processedMap;
  }
  
  if (Array.isArray(value)) {
    return value.map(item => postprocessValue(item));
  }
  
  return value;
}

// Main decoding function
export function decodeS5(data: Uint8Array): any {
  if (!mayHoldChangedText(data)) return encoder.decode(data);
  return decodeExactly(data) ?? encoder.decode(data);
}

/** What the CBOR library alone makes of a text that it has stored (see `decodeExactly`). */
export function readBack(text: string): string {
  return /^\ufeff|[\ud800-\udfff]/u.test(text) ? encoder.decode(encoder.encode(text)) : text;
}

// The CBOR library changes two kinds of text when it reads them: half an emoji (three bytes from
// ED A0 80 to ED BF BF) becomes three replacement characters, and U+FEFF (EF BB BF) at the
// beginning of a long text is dropped. Two file names could become the same one by that, and the
// next save of the folder lost one of the files.

const isHalfEmoji = (data: Uint8Array, at: number) => data[at] === 0xed && data[at + 1] >= 0xa0;
const isMark = (data: Uint8Array, at: number) => data[at] === 0xef && data[at + 1] === 0xbb && data[at + 2] === 0xbf;

/** Quick test, for the bytes of a whole value or of one text. May say yes for bytes in a hash. */
function mayHoldChangedText(data: Uint8Array): boolean {
  for (let at = data.indexOf(0xed); at >= 0; at = data.indexOf(0xed, at + 1)) if (isHalfEmoji(data, at)) return true;
  for (let at = data.indexOf(0xef); at >= 0; at = data.indexOf(0xef, at + 1)) if (isMark(data, at)) return true;
  return false;
}

/**
 * Decode with every such text as it was stored. The texts are taken out, a unique text is put in the place of
 * each, the library decodes the rest, and they are put back. `undefined` if there is nothing to do
 * or if this is not one complete, ordinary value: then the library alone decides what it is.
 */
function decodeExactly(data: Uint8Array): any {
  const exact = new Map<string, string>();
  const parts: Uint8Array[] = [];
  const mark = `s5js ${Math.random()} `;
  let copied = 0;
  let at = 0;

  const length = (info: number): number => {
    if (info < 24) return info;
    if (info > 27) throw new RangeError("not of a fixed length");
    let n = 0;
    for (let i = 1 << (info - 24); i > 0; i--) n = n * 256 + data[at++];
    return n;
  };
  const skip = (inTag: boolean): void => {
    if (!(at < data.length)) throw new RangeError("incomplete");
    const start = at;
    const first = data[at++];
    const kind = first >> 5;
    const n = length(first & 31);
    if (kind === 2) at += n;
    else if (kind === 3) {
      const text = data.subarray(at, at + n);
      at += n;
      if (inTag || at > data.length || !(isMark(text, 0) || mayHoldChangedText(text))) return;
      const instead = `${mark}${exact.size}`;
      exact.set(instead, exactText(text));
      parts.push(data.subarray(copied, start), encoder.encode(instead));
      copied = at;
    } else if (kind === 4 || kind === 5) {
      for (let i = kind === 4 ? n : 2 * n; i > 0; i--) skip(inTag);
    } else if (kind === 6) skip(true);
  };
  try {
    skip(false);
  } catch {
    return undefined;
  }
  if (at !== data.length || exact.size === 0) return undefined;
  parts.push(data.subarray(copied));

  const putBack = (value: any): any => {
    if (typeof value === "string") return exact.get(value) ?? value;
    if (Array.isArray(value)) return value.map(putBack);
    if (value instanceof Map) return new Map([...value].map(([k, v]) => [putBack(k), putBack(v)]));
    return value;
  };
  const all = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let to = 0;
  for (const p of parts) {
    all.set(p, to);
    to += p.length;
  }
  return putBack(encoder.decode(all));
}

/** UTF-8 to text, with halves of emoji and U+FEFF as they are. */
function exactText(bytes: Uint8Array): string {
  const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
  let text = "";
  let from = 0;
  for (let at = 0; at < bytes.length; at++) {
    if (!isHalfEmoji(bytes, at) || at + 2 >= bytes.length) continue;
    text += utf8.decode(bytes.subarray(from, at));
    text += String.fromCharCode(0xd000 | ((bytes[at + 1] & 0x3f) << 6) | (bytes[at + 2] & 0x3f));
    from = at + 3;
    at += 2;
  }
  return text + utf8.decode(bytes.subarray(from));
}

// Helper to create ordered map from object
export function createOrderedMap<V>(obj: Record<string, V>): Map<string, V> {
  const entries = Object.entries(obj).sort((a, b) => a[0].localeCompare(b[0]));
  return new Map(entries);
}

// Export encoder instances for testing
export const s5Encoder = encoder;
export const s5Decoder = encoder; // Same instance handles both