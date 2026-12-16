/**
 * Golden vectors for the secure storage in utils/storage (the session secrets
 * in localStorage). `storage.golden.json` was written by the ORIGINAL code
 * (the full crypto-js build): a session saved by any earlier version must
 * still load, or its owner would be signed out by an update.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import FullCryptoJS from 'crypto-js';

import golden from './storage.golden.json';

const env = vi.hoisted(() => {
  // utils/storage binds to window.localStorage when it is imported.
  const store = new Map<string, string>();
  const localStorage = {
    get length() {
      return store.size;
    },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  };
  (globalThis as Record<string, unknown>).window = { localStorage };
  (globalThis as Record<string, unknown>).localStorage = localStorage;
  return { localStorage };
});

import { secureLoad, secureReset, secureSave } from './storage';

afterAll(() => {
  delete (globalThis as Record<string, unknown>).window;
  delete (globalThis as Record<string, unknown>).localStorage;
});

describe('secure storage', () => {
  it.each(golden.items.map((v) => [v.key, v] as const))('loads %s as the original stored it', (_k, v) => {
    env.localStorage.setItem(v.hashedKey, v.stored);
    expect(secureLoad(v.key)).toBe(v.value);
  });

  it.each(golden.items.map((v) => [v.key, v] as const))('saves %s so the original can load it', (_k, v) => {
    env.localStorage.clear();
    secureSave(v.key, v.value);
    expect(env.localStorage.length).toBe(1);
    const stored = env.localStorage.getItem(v.hashedKey) as string;
    expect(stored).toMatch(/^U2FsdGVkX1/); // OpenSSL "Salted__" format, as before
    // secure-web-storage JSON-encodes the already JSON-encoded record once more.
    const plain = FullCryptoJS.AES.decrypt(stored, 'my secret key').toString(FullCryptoJS.enc.Utf8);
    expect(JSON.parse(JSON.parse(plain))).toEqual({ data: v.value });
    expect(secureLoad(v.key)).toBe(v.value);
    secureReset(v.key);
    expect(env.localStorage.getItem(v.hashedKey)).toBeNull();
  });

  it('a missing key loads as undefined', () => {
    expect(secureLoad('nothing_here')).toBeUndefined();
  });
});

