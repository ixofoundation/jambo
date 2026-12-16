/**
 * The sign-out clears repeat a few names owned by on-demand modules (so that
 * sign-out never needs their code). These tests fail when an owner changes one.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import matrixConstants from '@constants/matrix';
import { DECK_PREFS_KEY_PREFIX, LOCAL_CURRENCY_KEY_PREFIX, MATRIX_TOKEN_KEYS } from './signOutClear';

const source = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');

describe('names shared with the on-demand modules', () => {
  it('deck preferences prefix = utils/deckPrefs KEY_PREFIX', () => {
    expect(source('../../utils/deckPrefs.ts')).toContain(`const KEY_PREFIX = '${DECK_PREFS_KEY_PREFIX}';`);
  });

  it('local currency prefix = utils/localCurrency CACHE_PREFIX', () => {
    expect(source('../../utils/localCurrency.ts')).toContain(`const CACHE_PREFIX = '${LOCAL_CURRENCY_KEY_PREFIX}';`);
  });

  it('Matrix tokens = the keys utils/matrix clearLocalStore resets', () => {
    const body = source('../../utils/matrix.ts').match(/export function clearLocalStore\(\) \{([\s\S]*?)\n\}/)?.[1] ?? '';
    const names = Array.from(body.matchAll(/secureReset\(cons\.secretKey\.(\w+)\)/g)).map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    const keys = names.map((n) => (matrixConstants.secretKey as Record<string, string>)[n]);
    expect(MATRIX_TOKEN_KEYS).toEqual(keys);
    expect(body).toContain(`key.startsWith('mx_') || key.startsWith('matrix-js-sdk')`);
  });
});
