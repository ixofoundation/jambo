/**
 * Guards the `@scure/base` pin in package.json `resolutions` (docs/performance.md).
 *
 * `@cosmjs/encoding` 0.39.0 decodes with `limit = Infinity`; `@scure/base` 2.3.0 and later throw
 * "limit: expected safe integer, got Infinity" for that, so every address decode in the app would
 * fail. This runs cosmjs exactly as the app resolves it.
 */
import { describe, expect, it } from 'vitest';
import { fromBech32, toBech32 } from '@cosmjs/encoding';

describe('@cosmjs/encoding bech32 with the pinned @scure/base', () => {
  it('decodes an ixo address without an explicit limit', () => {
    const data = Uint8Array.from({ length: 20 }, (_, i) => i + 1);
    const address = toBech32('ixo', data);
    const decoded = fromBech32(address);
    expect(decoded.prefix).toBe('ixo');
    expect(Array.from(decoded.data)).toEqual(Array.from(data));
  });
});
