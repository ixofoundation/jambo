/**
 * PIN encryption of mnemonics stored in Matrix room state: AES-256-CBC with
 * PKCS#7 padding, key = UTF-8(pin.padEnd(32)) used as raw bytes, a random
 * 16-byte IV, stored as "ivHex:ciphertextHex".
 *
 * Byte-for-byte the format of the original node:crypto / crypto-browserify
 * version, on crypto-js's AES core (a few kB instead of crypto-browserify).
 * Golden vectors from the original: utils/encryption.test.ts. Errors where it
 * threw: a key that is not 32 bytes, an IV that is not 16 bytes, ciphertext
 * that is empty or not whole blocks, bad padding (a wrong PIN, mostly).
 */
import AES from 'crypto-js/aes';
import CryptoJS from 'crypto-js/core';
import NoPadding from 'crypto-js/pad-nopadding';

type WordArray = CryptoJS.lib.WordArray;

function toWordArray(bytes: Uint8Array): WordArray {
  const words: number[] = [];
  for (let i = 0; i < bytes.length; i++) words[i >>> 2] |= bytes[i] << (24 - (i % 4) * 8);
  return CryptoJS.lib.WordArray.create(words, bytes.length);
}

function toBytes(wordArray: WordArray): Uint8Array {
  const out = new Uint8Array(wordArray.sigBytes);
  for (let i = 0; i < out.length; i++) out[i] = (wordArray.words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
  return out;
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return hex;
}

/** Like Buffer.from(hex, 'hex'): reads whole hex pairs and stops at the first one that is not. */
function fromHex(hex: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const pair = hex.slice(i, i + 2);
    if (!/^[0-9a-fA-F]{2}$/.test(pair)) break;
    out.push(parseInt(pair, 16));
  }
  return Uint8Array.from(out);
}

function keyOf(password: string): WordArray {
  const key = new TextEncoder().encode(password.padEnd(32));
  if (key.length !== 32) throw new TypeError(`invalid key length ${key.length}`);
  return toWordArray(key);
}

export function encrypt(text: string, password: string) {
  const key = keyOf(password);
  const iv = new Uint8Array(16);
  crypto.getRandomValues(iv);
  const encrypted = AES.encrypt(toWordArray(new TextEncoder().encode(text)), key, { iv: toWordArray(iv) });
  return toHex(iv) + ':' + toHex(toBytes(encrypted.ciphertext));
}

export function decrypt(text: string, password: string) {
  const [ivHex, encryptedHex] = text.split(':');
  const key = keyOf(password);
  const iv = fromHex(ivHex || '');
  if (iv.length !== 16) throw new TypeError(`invalid iv length ${iv.length}`);
  const encrypted = fromHex(encryptedHex || '');
  if (encrypted.length === 0 || encrypted.length % 16 !== 0) throw new Error('wrong final block length');
  const padded = toBytes(
    AES.decrypt(CryptoJS.lib.CipherParams.create({ ciphertext: toWordArray(encrypted) }), key, {
      iv: toWordArray(iv),
      padding: NoPadding,
    }),
  );
  // PKCS#7, checked as OpenSSL and crypto-browserify check it.
  const n = padded[padded.length - 1];
  if (n < 1 || n > 16) throw new Error('unable to decrypt data');
  for (let i = padded.length - n; i < padded.length; i++) {
    if (padded[i] !== n) throw new Error('unable to decrypt data');
  }
  // Invalid UTF-8 becomes U+FFFD, as Buffer#toString did.
  return new TextDecoder().decode(padded.subarray(0, padded.length - n));
}
