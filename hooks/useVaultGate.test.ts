import { describe, expect, it } from 'vitest';

import { vaultGateState } from './useVaultGate';

/** Review finding 1(d): a deck opened by the early read must still show a Data Store failure. */
describe('vaultGateState', () => {
  it('early value shown, Data Store fails: failed, not pending', () => {
    expect(vaultGateState({ shown: true, matrixHydrated: false, status: 'error', idleGraceOver: false })).toEqual({
      pending: false,
      failed: true,
      hydrated: true,
    });
  });
  it('early value shown, Data Store still loading: open, not failed', () => {
    expect(vaultGateState({ shown: true, matrixHydrated: false, status: 'loading', idleGraceOver: true })).toEqual({
      pending: false,
      failed: false,
      hydrated: true,
    });
  });
  it('nothing shown yet: pending until hydration or failure (as before)', () => {
    expect(
      vaultGateState({ shown: false, matrixHydrated: false, status: 'loading', idleGraceOver: false }).pending,
    ).toBe(true);
    expect(vaultGateState({ shown: false, matrixHydrated: false, status: 'idle', idleGraceOver: true })).toEqual({
      pending: false,
      failed: true,
      hydrated: false,
    });
    expect(vaultGateState({ shown: true, matrixHydrated: true, status: 'error', idleGraceOver: true }).failed).toBe(
      false,
    );
  });
});
