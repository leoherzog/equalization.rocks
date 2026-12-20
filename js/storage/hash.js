// SHA-256 helper (ARCHITECTURE.md §2.5, §4.1). `songId` is the lowercase hex SHA-256 of the file
// bytes; model files are verified against the registry's SHA-256 (§5.4).
// Pure module: `crypto.subtle` is read only inside the function (Node 24, windows and workers have it).

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/**
 * Lowercase hex SHA-256 of a buffer. WebCrypto rejects views on a SharedArrayBuffer (§0.2), so a
 * shared input is copied into a plain buffer first.
 * @param {ArrayBuffer|ArrayBufferView} buf
 * @returns {Promise<string>}
 */
export async function sha256Hex(buf) {
  /** @type {ArrayBuffer|ArrayBufferView} */
  let data = buf;
  const shared = typeof SharedArrayBuffer === 'function'
    && ((buf instanceof SharedArrayBuffer) || (ArrayBuffer.isView(buf) && buf.buffer instanceof SharedArrayBuffer));
  if (shared) {
    const view = ArrayBuffer.isView(buf)
      ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      : new Uint8Array(/** @type {SharedArrayBuffer} */ (buf));
    data = view.slice(); // TypedArray#slice allocates a fresh, non-shared ArrayBuffer
  } else if (!(buf instanceof ArrayBuffer) && !ArrayBuffer.isView(buf)) {
    throw new TypeError('sha256Hex expects an ArrayBuffer or a typed array / DataView');
  }
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data));
  let out = '';
  for (let i = 0; i < digest.length; i++) out += HEX[digest[i]];
  return out;
}
