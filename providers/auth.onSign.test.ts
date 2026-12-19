/**
 * `useAuth().onSign` is the only link between the off-ramp (hooks/useOfframp) and the signer
 * (lib/authHub/signAndBroadcast). The funding permit's TX `timeout_height` and memo marker must
 * cross it unchanged: if the provider dropped either, every other test would stay green while
 * mainnet transfers went out unbound. The real AuthProvider runs here; only the signer module,
 * storage and the app shell's side effects are stubbed. Nothing is signed or broadcast.
 */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeBrowser } from 'lib/authHub/testing/fakeBrowser';
import { act, render, settle } from 'lib/authHub/testing/render';
import type { AuthContextType } from '@contexts/auth';

const mocks = vi.hoisted(() => ({
  secure: new Map<string, string>(),
  signAndBroadcast: vi.fn(),
}));

vi.mock('@utils/storage', () => ({
  secureSave: (key: string, value: string) => mocks.secure.set(key, value),
  secureLoad: (key: string) => mocks.secure.get(key) ?? null,
  secureReset: (key: string) => mocks.secure.delete(key),
}));
vi.mock('@utils/matrix', () => ({ logoutMatrixClient: vi.fn() }));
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

let auth: AuthContextType;
function Probe() {
  auth = useAuth();
  return null;
}

const MSGS = [{ typeUrl: '/ibc.applications.transfer.v1.MsgTransfer', value: {} }];
const MEMO = 'Withdraw USDC yc:3f0c2a1e-6f0b-4a53-9b61-0e4f0a1c2d3e';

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
      sessionAuthenticatorId: '27200',
      edSigningMnemonic: 'ed words',
      matrixMnemonic: 'matrix words',
      matrixUserId: '@did-ixo-ixo1abc:ixo.test',
      matrixRoomId: '!room:ixo.test',
    }),
  );
  await settle();
}

beforeEach(() => {
  installFakeBrowser('https://jambo.test/profile/offramp');
  mocks.secure.clear();
  mocks.signAndBroadcast.mockReset();
  mocks.signAndBroadcast.mockResolvedValue({ code: 0, transactionHash: 'AB' });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AuthProvider onSign → signAndBroadcastWithSessionKey', () => {
  it('forwards the timeout height, the memo and onSigned unchanged, with the session key', async () => {
    await signedIn();
    const onSigned = vi.fn();
    await act(async () => {
      await auth.onSign(MSGS, 'Withdraw USDC', { memo: MEMO, timeoutHeight: '20617530', onSigned });
    });
    expect(mocks.signAndBroadcast).toHaveBeenCalledTimes(1);
    const params = mocks.signAndBroadcast.mock.calls[0][0];
    expect(params).toMatchObject({
      address: 'ixo1abc',
      messages: MSGS,
      sessionMnemonic: 'session words',
      sessionAuthenticatorId: '27200',
      memo: MEMO,
      timeoutHeight: '20617530',
    });
    expect(params.onSigned).toBe(onSigned);
  });

  it('without a timeout height none is passed (no height on other transactions)', async () => {
    await signedIn();
    await act(async () => {
      await auth.onSign(MSGS, undefined, { memo: 'Withdraw USDC' });
    });
    const params = mocks.signAndBroadcast.mock.calls[0][0];
    expect(params.memo).toBe('Withdraw USDC');
    expect(params.timeoutHeight).toBeUndefined();
  });
});
