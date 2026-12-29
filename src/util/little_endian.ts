export function encodeLittleEndian(value: number, length: number): Uint8Array {
    const buffer = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        // Not `& 0xff` and `>> 8`: those work with 32 bits and are wrong from 2^31 on.
        const byte = ((value % 256) + 256) % 256;
        buffer[i] = byte;
        value = (value - byte) / 256;
    }
    return buffer;
}

export function decodeLittleEndian(bytes: Uint8Array): number {
    let total = 0;
    for (let i = 0; i < bytes.length; i++) {
        total += bytes[i] * Math.pow(256, i);
    }
    return total;
}
