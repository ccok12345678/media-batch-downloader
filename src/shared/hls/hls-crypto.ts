/**
 * Web Crypto AES-128-CBC decryption helpers for HLS (#EXT-X-KEY:METHOD=AES-128).
 */

export function parseHexString(hex: string): Uint8Array {
  let clean = hex.trim();
  if (clean.startsWith('0x') || clean.startsWith('0X')) {
    clean = clean.slice(2);
  }
  clean = clean.replace(/[^0-9a-fA-F]/g, '');
  if (clean.length % 2 === 1) {
    clean = `0${clean}`;
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Builds the 16-byte AES-128-CBC initialization vector per RFC 8216 Section 5.2:
 * - If IV is explicitly specified in #EXT-X-KEY, parse hex and left-pad to 16 bytes.
 * - Otherwise, encode the segment's media sequence number as a big-endian 128-bit integer.
 */
export function buildAes128Iv(mediaSequence: number, explicitIvHex?: string): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(new ArrayBuffer(16));
  if (explicitIvHex && explicitIvHex.trim()) {
    const parsed = parseHexString(explicitIvHex);
    if (parsed.length >= 16) {
      iv.set(parsed.subarray(parsed.length - 16), 0);
    } else {
      iv.set(parsed, 16 - parsed.length);
    }
    return iv;
  }

  let seq = BigInt(Math.max(0, Math.floor(mediaSequence)));
  for (let i = 15; i >= 0 && seq > 0n; i--) {
    iv[i] = Number(seq & 0xffn);
    seq >>= 8n;
  }
  return iv;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export async function importAes128Key(keyBytes: Uint8Array): Promise<CryptoKey> {
  if (keyBytes.byteLength !== 16) {
    throw new Error(`無效的 AES-128 金鑰長度：預期 16 bytes，實際 ${keyBytes.byteLength} bytes`);
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('目前環境不支援 Web Crypto API，無法解密 AES-128 串流');
  }
  return subtle.importKey('raw', toArrayBufferView(keyBytes), { name: 'AES-CBC' }, false, ['decrypt']);
}

export async function decryptAes128Cbc(
  ciphertext: Uint8Array,
  keyOrBytes: Uint8Array | CryptoKey,
  iv: Uint8Array
): Promise<Uint8Array> {
  if (iv.byteLength !== 16) {
    throw new Error(`無效的 AES-128 IV 長度：預期 16 bytes，實際 ${iv.byteLength} bytes`);
  }
  if (ciphertext.byteLength === 0) {
    return new Uint8Array(0);
  }

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('目前環境不支援 Web Crypto API，無法解密 AES-128 串流');
  }

  const cryptoKey =
    keyOrBytes instanceof Uint8Array ? await importAes128Key(keyOrBytes) : keyOrBytes;

  const decrypted = await subtle.decrypt(
    { name: 'AES-CBC', iv: toArrayBufferView(iv) },
    cryptoKey,
    toArrayBufferView(ciphertext)
  );

  return new Uint8Array(decrypted);
}
