/**
 * Sign-out when the on-demand code chunks fail to load (a deploy removed them,
 * or the connection drops): every saved secret, the Matrix tokens, the
 * per-account caches and the registered in-memory caches are still cleared,
 * and the page still leaves for /auth. See auth.signOut.test.ts.
 */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeBrowser, type FakeBrowser } from 'lib/authHub/testing/fakeBrowser';
import { act, render, settle } from 'lib/authHub/testing/render';
import type { AuthContextType } from '@contexts/auth';

const mocks = vi.hoisted(() => ({ secure: new Map<string, string>() }));

function chunkFails(name: string): never {
  const err = new Error(`Loading chunk ${name} failed.`);
  err.name = 'ChunkLoadError';
  throw err;
}

vi.mock('@utils/storage', () => ({
  secureSave: (key: string, value: string) => mocks.secure.set(key, value),
  secureLoad: (key: string) => mocks.secure.get(key) ?? null,
  secureReset: (key: string) => mocks.secure.delete(key),
}));
vi.mock('@utils/matrix', () => chunkFails('matrix'));
vi.mock('@utils/kyc/hubCredentials', () => chunkFails('hubCredentials'));
vi.mock('@utils/approvePayment', () => chunkFails('approvePayment'));
vi.mock('@utils/deckPrefs', () => chunkFails('deckPrefs'));
vi.mock('@utils/localCurrency', () => chunkFails('localCurrency'));
vi.mock('lib/authHub/signAndBroadcast', () => chunkFails('signAndBroadcast'));
vi.mock('lib/analytics/client', () => ({
  buildUserTraits: () => ({}),
  identify: vi.fn(),
  resetAnalytics: vi.fn(),
  track: vi.fn(),
}));
vi.mock('@store/index', () => ({
  store: { dispatch: vi.fn(), getState: () => ({ account: {} }) },
  persistor: { purge: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) },
}));

import { AuthProvider } from './auth';
import { useAuth } from '@hooks/useAuth';
import authConstants from '@constants/auth';
import matrixConstants from '@constants/matrix';
import { onSignOut } from 'lib/session/signOutClear';

let browser: FakeBrowser;
let auth: AuthContextType;

function Probe() {
  auth = useAuth();
  return null;
}

beforeEach(() => {
  browser = installFakeBrowser('https://jambo.test/settings');
  mocks.secure.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('sign-out when the code chunks fail to load', () => {
  it('still clears everything at once and leaves for /auth', async () => {
    await render(createElement(AuthProvider, null, createElement(Probe)));
    await act(async () =>
      auth.loginWithAuthHub({
        address: 'ixo1abc',
        did: 'did:ixo:ixo1abc',
        displayName: null,
        email: null,
        authProvider: null,
        sessionMnemonic: 'session words',
        sessionAuthenticatorId: '1',
        edSigningMnemonic: 'ed words',
        matrixMnemonic: 'matrix words',
        matrixUserId: null,
        matrixRoomId: null,
      }),
    );
    await settle();
    for (const key of Object.values(matrixConstants.secretKey)) mocks.secure.set(key, `v:${key}`);
    browser.localStorage.setItem('yoma_deck_skipped:ixo1abc', '[]');
    browser.localStorage.setItem('yoma_local_currency:ixo1abc', '{}');
    browser.localStorage.setItem('matrix-js-sdk:stray', '1');
    const registered = vi.fn();
    const off = onSignOut(registered);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    let done: Promise<void> | undefined;
    act(() => {
      done = auth.logout();
    });
    for (const key of Object.values(authConstants.secretKey)) expect(mocks.secure.has(key), key).toBe(false);
    expect(browser.localStorage.getItem('yoma_deck_skipped:ixo1abc')).toBeNull();
    expect(browser.localStorage.getItem('yoma_local_currency:ixo1abc')).toBeNull();
    expect(registered).toHaveBeenCalledTimes(1);

    // The Matrix chunk fails: its tokens are cleared without it, before any timer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    for (const key of [
      matrixConstants.secretKey.ACCESS_TOKEN,
      matrixConstants.secretKey.DEVICE_ID,
      matrixConstants.secretKey.USER_ID,
      matrixConstants.secretKey.BASE_URL,
      matrixConstants.secretKey.CRYPTO_DB_PREFIX,
    ])
      expect(mocks.secure.has(key), key).toBe(false);
    expect(browser.localStorage.getItem('matrix-js-sdk:stray')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
      await done;
    });
    expect(auth.isLoggedIn).toBe(false);
    expect(browser.window.location.href).toBe('/auth');
    off();
  });

  it('signing with a missing chunk fails like any signing error and hides the overlay', async () => {
    await render(createElement(AuthProvider, null, createElement(Probe)));
    await act(async () =>
      auth.loginWithAuthHub({
        address: 'ixo1abc',
        did: 'did:ixo:ixo1abc',
        displayName: null,
        email: null,
        authProvider: null,
        sessionMnemonic: 'session words',
        sessionAuthenticatorId: '1',
        edSigningMnemonic: null,
        matrixMnemonic: null,
        matrixUserId: null,
        matrixRoomId: null,
      }),
    );
    await settle();
    await act(async () => {
      // vitest wraps a mock factory's error; the browser rejects with the ChunkLoadError itself.
      const err = await auth.onSign([{ typeUrl: '/x.MsgSend', value: {} }]).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(((err as Error).cause as Error | undefined)?.name ?? (err as Error).name).toBe('ChunkLoadError');
    });
    // The session is kept: a failed load is not a sign-out.
    expect(mocks.secure.get(authConstants.secretKey.SESSION_MNEMONIC)).toBe('session words');
    expect(auth.isLoggedIn).toBe(true);
  });
});
