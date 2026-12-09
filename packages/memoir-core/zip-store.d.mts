export function encodeZip(entries: Array<{ path: string; content: Uint8Array | string }>): Uint8Array
export function decodeZip(bytes: Uint8Array | ArrayBuffer): Map<string, Uint8Array>
