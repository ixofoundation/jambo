import { describe, expect, it, vi } from 'vitest';
import { sha256 as cosmSha256 } from '@cosmjs/crypto';
import { toHex } from '@cosmjs/encoding';

vi.mock('@utils/storage', () => ({ secureLoad: () => undefined, secureSave: () => {}, secureReset: () => {} }));

import {
  generatePassphraseFromMnemonic,
  generatePasswordFromMnemonic,
  generateRecoveryPhraseFromMnemonic,
} from '@utils/matrix';
import { computeCredentialCid } from '@utils/matrixCredential';

// Golden vectors produced by the previous code (sha256 from @cosmjs/crypto, toHex from
// @cosmjs/encoding) before the switch to @noble/hashes. These derive the Data Store secret
// storage phrase and the credential ids already stored: they must never change.
const MNEMONIC = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
const UNICODE = 'word ünïcödé 你好 😀';

const oldPhrase = (m: string) =>
  Buffer.from(cosmSha256(new TextEncoder().encode(m.replace(/ /g, ''))))
    .toString('base64')
    .slice(0, 32);

describe('Matrix secrets derived from the mnemonic (golden vectors)', () => {
  it('recovery phrase and passphrase are unchanged', () => {
    expect(generateRecoveryPhraseFromMnemonic(MNEMONIC)).toBe('LrcbaigLRtv4OefI+HySfYQNOexcfk90');
    expect(generatePassphraseFromMnemonic(MNEMONIC)).toBe('LrcbaigLRtv4OefI+HySfYQNOexcfk90');
    expect(generateRecoveryPhraseFromMnemonic(UNICODE)).toBe('U6GFQz/SW0zTEnEno4Nti7I2z/vooZH6');
    expect(generateRecoveryPhraseFromMnemonic('')).toBe('47DEQpj8HBSa+/TImW+5JCeuQeRkm5NM');
  });

  it('match the old @cosmjs/crypto derivation on varied input', () => {
    for (const m of [MNEMONIC, UNICODE, '', ' a b c ', 'x'.repeat(1000)]) {
      expect(generateRecoveryPhraseFromMnemonic(m)).toBe(oldPhrase(m));
      expect(generatePassphraseFromMnemonic(m)).toBe(oldPhrase(m));
    }
  });

  it('password (md5) is unchanged', () => {
    expect(generatePasswordFromMnemonic(MNEMONIC)).toBe('M2VmYmI5OTM4OTI0OWM4Nzgz');
  });
});

describe('credential id (golden vectors)', () => {
  it('is unchanged', () => {
    expect(computeCredentialCid({ b: ['x', 'ü'], a: 1 })).toBe(
      'sha256:ead221d71d9fe40f697c1100f221908a33639931ad902300af175ac4930aa1ef',
    );
  });

  it('matches the old @cosmjs derivation', () => {
    const cred = { z: { y: [1, 2, { x: '😀' }] }, a: null, m: 'ünï' };
    const canonical = JSON.stringify({ a: null, m: 'ünï', z: { y: [1, 2, { x: '😀' }] } });
    expect(computeCredentialCid(cred)).toBe('sha256:' + toHex(cosmSha256(new TextEncoder().encode(canonical))));
  });
});
