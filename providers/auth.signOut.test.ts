/**
 * Sign-out clears the session at once, without waiting for any code chunk or
 * the network (lib/session/signOutClear): the saved auth secrets, the
 * per-account caches and every in-memory cache synchronously when logout()
 * starts; the Matrix tokens as soon as the Matrix code is there or is known
 * not to come, and in any case before the page leaves.
 *
 * This file: the network is down (the Matrix server logout never answers).
 * auth.signOutChunkFail.test.ts: the code chunks fail to load.
 */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeBrowser, type FakeBrowser } from 'lib/authHub/testing/fakeBrowser';
import { act, render, settle } from 'lib/authHub/testing/render';
import type { AuthContextType } from '@contexts/auth';

const mocks = vi.hoisted(() => ({
  secure: new Map<string, string>(),
  logoutMatrixClient: vi.fn(),
  clearHubCredentialCache: vi.fn(),
  clearRejectedKycCredentials: vi.fn(),
  clearDeckPrefsStorage: vi.fn(),
  clearLocalCurrencyStorage: vi.fn(),
  signAndBroadcast: vi.fn(),
}));

vi.mock('@utils/storage', () => ({
  secureSave: (key: string, value: string) => mocks.secure.set(key, value),
  secureLoad: (key: string) => mocks.secure.get(key) ?? null,
  secureReset: (key: string) => mocks.secure.delete(key),
}));
vi.mock('@utils/matrix', () => ({ logoutMatrixClient: mocks.logoutMatrixClient }));
vi.mock('@utils/kyc/hubCredentials', () => ({ clearHubCredentialCache: mocks.clearHubCredentialCache }));
vi.mock('@utils/approvePayment', () => ({ clearRejectedKycCredentials: mocks.clearRejectedKycCredentials }));
vi.mock('@utils/deckPrefs', () => ({ clearDeckPrefsStorage: mocks.clearDeckPrefsStorage }));
vi.mock('@utils/localCurrency', () => ({ clearLocalCurrencyStorage: mocks.clearLocalCurrencyStorage }));
vi.mock('lib/authHub/signAndBroadcast', () => ({ signAndBroadcastWithSessionKey: mocks.signAndBroadcast }));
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

const AUTH_KEYS = Object.values(authConstants.secretKey);
const MATRIX_TOKEN = matrixConstants.secretKey.ACCESS_TOKEN;

async function signedIn() {
  await render(createElement(AuthProvider, null, createElement(Probe)));
  await act(async () =>
    auth.loginWithAuthHub({
      address: 'ixo1abc',
      did: 'did:ixo:ixo1abc',
      displayName: 'Ada',
      email: 'ada@example.org',
      authProvider: 'yoma',
      sessionMnemonic: 'session words',
      sessionAuthenticatorId: '1',
      edSigningMnemonic: 'ed words',
      matrixMnemonic: 'matrix words',
      matrixUserId: '@did-ixo-ixo1abc:ixo.test',
      matrixRoomId: '!room:ixo.test',
    }),
  );
  await settle();
  // What a running session leaves in this browser.
  mocks.secure.set(MATRIX_TOKEN, 'syt_token');
  mocks.secure.set(matrixConstants.secretKey.BASE_URL, 'https://ixo.test');
  browser.localStorage.setItem('yoma_deck_saved:ixo1abc', '["a"]');
  browser.localStorage.setItem('yoma_local_currency:ixo1abc', '{"currency":"KES"}');
  browser.localStorage.setItem('mx_ixo_session_lock_owner', 'tab-1');
  browser.localStorage.setItem('unrelated', 'kept');
  expect(mocks.secure.get(authConstants.secretKey.SESSION_MNEMONIC)).toBe('session words');
}

function expectSessionGoneExceptMatrixToken() {
  for (const key of AUTH_KEYS) expect(mocks.secure.has(key), key).toBe(false);
  expect(browser.localStorage.getItem('yoma_deck_saved:ixo1abc')).toBeNull();
  expect(browser.localStorage.getItem('yoma_local_currency:ixo1abc')).toBeNull();
  expect(browser.localStorage.getItem('qi.session')).toBeNull();
  expect(browser.localStorage.getItem('unrelated')).toBe('kept');
}

beforeEach(() => {
  browser = installFakeBrowser('https://jambo.test/settings');
  mocks.secure.clear();
  for (const m of [
    mocks.logoutMatrixClient,
    mocks.clearHubCredentialCache,
    mocks.clearRejectedKycCredentials,
    mocks.clearDeckPrefsStorage,
    mocks.clearLocalCurrencyStorage,
    mocks.signAndBroadcast,
  ])
    m.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('sign-out while offline (the Matrix server logout never answers)', () => {
  it('clears secrets, account caches and registered in-memory caches synchronously, before any await', async () => {
    await signedIn();
    const registered = vi.fn();
    const unregister = onSignOut(registered);
    // Offline: the server-side logout hangs, as fetch does on a dead connection.
    mocks.logoutMatrixClient.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    let done: Promise<void> | undefined;
    act(() => {
      done = auth.logout();
    });
    // Nothing has been awaited yet.
    expectSessionGoneExceptMatrixToken();
    expect(registered).toHaveBeenCalledTimes(1);
    // The Matrix tokens too: a tab closed now leaves no Matrix session behind.
    expect(mocks.secure.has(MATRIX_TOKEN)).toBe(false);
    expect(mocks.secure.has(matrixConstants.secretKey.BASE_URL)).toBe(false);
    expect(browser.localStorage.getItem('mx_ixo_session_lock_owner')).toBeNull();

    // The server-side logout still gets the session, captured before the clear.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.logoutMatrixClient).toHaveBeenCalledTimes(1);
    expect(mocks.logoutMatrixClient.mock.calls[0][0]).toMatchObject({
      baseUrl: 'https://ixo.test',
      session: { homeServerUrl: 'https://ixo.test', accessToken: 'syt_token' },
    });

    // The 8 s safety net: the page leaves although the server never answered.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      await done;
    });
    expect(mocks.secure.has(MATRIX_TOKEN)).toBe(false);
    expect(mocks.secure.has(matrixConstants.secretKey.BASE_URL)).toBe(false);
    expect(browser.localStorage.getItem('mx_ixo_session_lock_owner')).toBeNull();
    expectSessionGoneExceptMatrixToken();
    expect(browser.window.location.href).not.toContain('/settings');
    expect(auth.isLoggedIn).toBe(false);
    unregister();
  });

  it('a failing registered clear does not stop the others', async () => {
    await signedIn();
    const first = vi.fn(() => {
      throw new Error('boom');
    });
    const second = vi.fn();
    const off1 = onSignOut(first);
    const off2 = onSignOut(second);
    mocks.logoutMatrixClient.mockResolvedValue(undefined);
    let done: Promise<void> | undefined;
    act(() => {
      done = auth.logout();
    });
    expect(first).toHaveBeenCalled();
    expect(second).toHaveBeenCalled();
    expectSessionGoneExceptMatrixToken();
    await act(async () => {
      await done;
    });
    off1();
    off2();
  });

  it('signing loads its code on use; a session that expired meanwhile is cleared before any load', async () => {
    await signedIn();
    mocks.signAndBroadcast.mockResolvedValue({ transactionHash: 'ABC' });
    let result: unknown;
    await act(async () => {
      result = await auth.onSign([{ typeUrl: '/ixo.claims.v1beta1.MsgSubmitClaim', value: {} }]);
    });
    expect(result).toEqual({ transactionHash: 'ABC' });
    expect(mocks.signAndBroadcast).toHaveBeenCalledTimes(1);

    // 25 hours later.
    mocks.secure.set(authConstants.secretKey.SESSION_CREATED_AT, String(Date.now() - 25 * 60 * 60 * 1000));
    await act(async () => {
      await expect(auth.onSign([{ typeUrl: '/x.MsgSend', value: {} }])).rejects.toThrow(/Session expired/);
    });
    expectSessionGoneExceptMatrixToken();
    expect(mocks.signAndBroadcast).toHaveBeenCalledTimes(1);
  });
});
