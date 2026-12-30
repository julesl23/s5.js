/**
 * Is this exactly one MessagePack value, with every stated length inside the buffer and no
 * extension type in it?
 *
 * Bytes from a peer are checked with this before they reach the decoder. The decoder's native part
 * (msgpackr-extract up to 3.0.3) reads past the end of the buffer for a text whose stated length
 * lies outside it, and the process ends with a fault that nothing can catch. Extension types are
 * refused because S5 messages use none and each one runs decoder code of its own.
 *
 * It only walks the structure: one step per value, each step takes at least one byte, so the work is
 * bounded by the length of the message whatever its containers promise.
 */
export function isPlainMsgpack(data: Uint8Array): boolean {
  const end = data.length;
  const uint = (at: number, bytes: number): number => {
    let n = 0;
    for (let i = 0; i < bytes; i++) n = n * 256 + data[at + i];
    return n;
  };
  let at = 0;
  let open = 1; // values still to come
  while (open > 0) {
    if (at >= end) return false;
    const t = data[at++];
    open--;
    let head = 0; // bytes of the length or count that follow the type
    let fixed = 0; // bytes of a value without a length
    let kind: "none" | "bytes" | "array" | "map" = "none";
    if (t <= 0x7f || t >= 0xe0) continue; // small numbers
    if (t <= 0x8f) { open += (t & 0x0f) * 2; continue; }
    if (t <= 0x9f) { open += t & 0x0f; continue; }
    if (t <= 0xbf) fixed = t & 0x1f; // short text
    else {
      switch (t) {
        case 0xc0: case 0xc2: case 0xc3: break; // nil, false, true
        case 0xc4: case 0xd9: head = 1; kind = "bytes"; break;
        case 0xc5: case 0xda: head = 2; kind = "bytes"; break;
        case 0xc6: case 0xdb: head = 4; kind = "bytes"; break;
        case 0xcc: case 0xd0: fixed = 1; break;
        case 0xcd: case 0xd1: fixed = 2; break;
        case 0xca: case 0xce: case 0xd2: fixed = 4; break;
        case 0xcb: case 0xcf: case 0xd3: fixed = 8; break;
        case 0xdc: head = 2; kind = "array"; break;
        case 0xdd: head = 4; kind = "array"; break;
        case 0xde: head = 2; kind = "map"; break;
        case 0xdf: head = 4; kind = "map"; break;
        default: return false; // 0xc1 is never used; 0xc7 to 0xc9 and 0xd4 to 0xd8 are extensions
      }
    }
    if (at + head > end) return false;
    const n = head ? uint(at, head) : 0;
    at += head;
    if (kind === "array") open += n;
    else if (kind === "map") open += n * 2;
    else {
      const length = kind === "bytes" ? n : fixed;
      if (length > end - at) return false;
      at += length;
    }
    // More values promised than bytes left: no need to walk on.
    if (open > end - at) return false;
  }
  return at === end;
}
