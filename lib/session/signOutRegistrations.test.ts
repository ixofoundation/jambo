/**
 * The modules that hold session data in memory register their clear with
 * `onSignOut` when they load, so sign-out clears them synchronously without
 * importing them (providers/auth no longer loads them to ask).
 */
import { describe, expect, it, vi } from 'vitest';

const registered = vi.hoisted(() => [] as Array<() => void>);

vi.mock('lib/session/signOutClear', async (importOriginal) => {
  const actual = await importOriginal<typeof import('lib/session/signOutClear')>();
  return {
    ...actual,
    onSignOut: (clear: () => void) => {
      registered.push(clear);
      return actual.onSignOut(clear);
    },
  };
});

describe('in-memory session caches register for sign-out', () => {
  it.each([
    ['utils/kyc/hubCredentials', 'clearHubCredentialCache'],
    ['utils/approvePayment', 'clearRejectedKycCredentials'],
    ['utils/deckPrefs', 'clearDeckPrefsStorage'],
    ['utils/localCurrency', 'clearLocalCurrencyStorage'],
    ['utils/secretStorageKeys', 'clearSecretStorageKeys'],
  ])('%s registers %s', async (path, name) => {
    const mod = (await import(/* @vite-ignore */ `../../${path}`)) as Record<string, unknown>;
    expect(typeof mod[name]).toBe('function');
    expect(registered).toContain(mod[name]);
  });
});
