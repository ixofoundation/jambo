/**
 * Golden vectors for utils/encryption (PIN-encrypted mnemonics stored in Matrix
 * room state): `encryption.golden.json` was produced by the ORIGINAL
 * implementation (node:crypto / crypto-browserify AES-256-CBC, key =
 * UTF-8(pin.padEnd(32)), random 16-byte IV, "ivHex:ciphertextHex"). Every
 * implementation must read what earlier ones stored, write what earlier ones
 * read, and fail where they failed (callers turn any decrypt error into
 * "Incorrect PIN").
 */
import { createDecipheriv } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import golden from './encryption.golden.json';

const fixed = vi.hoisted(() => ({ iv: null as null | Uint8Array }));
// The original took its IV from crypto.randomBytes, later ones from
// crypto.getRandomValues: both are pinned to the vector's IV here.
vi.mock('crypto', async (orig) => {
  const actual = await orig<typeof import('crypto')>();
  const randomBytes = (n: number) => (fixed.iv ? Buffer.from(fixed.iv) : actual.randomBytes(n));
  return { ...actual, default: { ...actual, randomBytes }, randomBytes };
});

import { encrypt, decrypt } from './encryption';

function pinIv(hex: string) {
  const iv = Uint8Array.from(Buffer.from(hex, 'hex'));
  fixed.iv = iv;
  const fill = (array: ArrayBufferView | null) => {
    if (array) new Uint8Array(array.buffer, array.byteOffset, 16).set(iv);
    return array;
  };
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(fill as typeof globalThis.crypto.getRandomValues);
}

/** The original decrypt, on node:crypto: proves new output stays readable by old code. */
function oldDecrypt(text: string, password: string) {
  const [ivHex, encryptedHex] = text.split(':');
  const d = createDecipheriv('aes-256-cbc', Buffer.from(password.padEnd(32)), Buffer.from(ivHex || '', 'hex'));
  return Buffer.concat([d.update(Buffer.from(encryptedHex || '', 'hex')), d.final()]).toString();
}

afterEach(() => {
  fixed.iv = null;
  vi.restoreAllMocks();
});

describe('reads what the original stored', () => {
  it.each(golden.roundtrip.map((v, i) => [i, v] as const))('vector %i', (_i, v) => {
    expect(decrypt(v.ciphertext, v.pin)).toBe(v.text.replace('\ud800', '�'));
  });
  it.each(golden.stored.map((v, i) => [i, v] as const))('random-IV ciphertext %i', (_i, v) => {
    expect(decrypt(v.ciphertext, v.pin)).toBe(v.text);
  });
});

describe('writes what the original wrote (same IV, same bytes) and what it reads', () => {
  it.each(golden.roundtrip.map((v, i) => [i, v] as const))('vector %i', (_i, v) => {
    pinIv(v.iv);
    const out = encrypt(v.text, v.pin);
    expect(out).toBe(v.ciphertext);
    expect(oldDecrypt(out, v.pin)).toBe(v.text.replace('\ud800', '�'));
  });
  it('a fresh random IV every time', () => {
    const a = encrypt('same text', '000000');
    const b = encrypt('same text', '000000');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f]{32}:[0-9a-f]{32}$/);
    expect(oldDecrypt(a, '000000')).toBe('same text');
  });
});

describe('fails where the original failed', () => {
  it.each(golden.wrong.map((v) => [v.pin, v] as const))('wrong PIN %s', (_pin, v) => {
    if (v.old.ok) {
      // A wrong PIN that passes the padding check: the same garbage (callers reject it as not a mnemonic).
      expect(Buffer.from(decrypt(v.ciphertext, v.pin), 'utf8').toString('base64')).toBe(v.old.value);
    } else {
      expect(() => decrypt(v.ciphertext, v.pin)).toThrow();
    }
  });
  it.each(golden.corrupted.map((v) => [v.name, v] as const))('corrupted input: %s', (_n, v) => {
    if (v.old.ok) expect(decrypt(v.input, v.pin)).toBe(v.old.value);
    else expect(() => decrypt(v.input, v.pin)).toThrow();
  });
  it.each(golden.badPins.map((v) => [v.name, v] as const))('%s', (_n, v) => {
    expect(v.encryptOld.ok).toBe(false);
    expect(v.decryptOld.ok).toBe(false);
    expect(() => encrypt('abandon ability', v.pin)).toThrow();
    expect(() => decrypt(golden.roundtrip[0].ciphertext, v.pin)).toThrow();
  });
});
