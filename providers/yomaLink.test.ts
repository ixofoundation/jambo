/**
 * Component tests for the Yoma hand-off end to end inside Jambo: the real
 * AuthProvider (sign-in, logout), YomaLinkProvider (link check, automatic
 * account switch, "Not the right account"), AuthGuard / GuestGuard and the
 * /auth page, with the network, Matrix, Redux and analytics stubbed. The hub
 * and Yoma are outside: a "round trip" is a fresh page load in the same tab
 * (same sessionStorage), as in the browser.
 */
import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeBrowser, type FakeBrowser } from 'lib/authHub/testing/fakeBrowser';
import { act, addWindowEvents, render, settle, type Rendered } from 'lib/authHub/testing/render';
import type { AuthContextType } from '@contexts/auth';

const mocks = vi.hoisted(() => {
  // Yoma's direct sign-in, as on staging (read by lib/authHub/config at import).
  process.env.NEXT_PUBLIC_AUTH_HUB_SSO_PROVIDER = 'yoma';
  return {
    yoma: true,
    router: {
      isReady: true,
      pathname: '/entities/[entityId]',
      asPath: '/',
      query: {},
      replace: vi.fn(),
      push: vi.fn(),
    },
    status: { email: null, yomaId: null, contact: null } as {
      email: string | null;
      yomaId: string | null;
      contact?: 'email' | 'phone' | null;
    },
    bound: { email: null, yomaId: null, contact: null } as {
      email: string | null;
      yomaId: string | null;
      contact?: 'email' | 'phone' | null;
    },
    getLinkStatus: vi.fn(),
    bindLink: vi.fn(),
    verifyHandOff: vi.fn(),
    successToast: vi.fn(),
  };
});

vi.mock('next/router', () => ({ useRouter: () => mocks.router }));
vi.mock('next/link', () => ({ default: (props: { children: unknown }) => props.children }));
vi.mock('@components/Toast/Toast', () => ({ successToast: mocks.successToast }));
vi.mock('@components/GradientBand/GradientBand', () => ({ default: () => null }));
vi.mock('@components/Icons/icons', () => ({ LogInIcon: () => null }));
vi.mock('lib/yomaSync/client', () => ({
  getLinkStatus: mocks.getLinkStatus,
  bindLink: mocks.bindLink,
  verifyHandOff: mocks.verifyHandOff,
}));
vi.mock('lib/analytics/client', () => ({
  track: vi.fn(),
  identify: vi.fn(),
  resetAnalytics: vi.fn(),
  buildUserTraits: vi.fn(() => ({})),
}));
vi.mock('lib/authHub/signAndBroadcast', () => ({ signAndBroadcastWithSessionKey: vi.fn() }));
vi.mock('lib/cleanupSession', () => ({ writeCleanupSession: vi.fn(), clearCleanupSession: vi.fn() }));
vi.mock('@utils/matrix', () => ({ logoutMatrixClient: vi.fn(async () => undefined) }));
vi.mock('@utils/secrets', () => ({ secret: {} }));
vi.mock('@utils/kyc/hubCredentials', () => ({ clearHubCredentialCache: vi.fn() }));
vi.mock('@utils/approvePayment', () => ({ clearRejectedKycCredentials: vi.fn() }));
vi.mock('@utils/storage', () => {
  const secure = new Map<string, string>();
  return {
    secureSave: (key: string, value: string) => secure.set(key, value),
    secureLoad: (key: string) => secure.get(key) ?? null,
    secureReset: (key: string) => secure.delete(key),
  };
});
vi.mock('@store/index', () => ({
  store: { dispatch: vi.fn(), getState: () => ({ account: {} }) },
  persistor: { purge: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) },
}));
vi.mock('lib/authHub/redirect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('lib/authHub/redirect')>();
  return {
    ...actual,
    get YOMA_SSO_AVAILABLE() {
      return mocks.yoma;
    },
  };
});

import { AuthProvider } from './auth';
import { YomaLinkProvider } from './yomaLink';
import { useAuth } from '@hooks/useAuth';
import AuthGuard from '@components/AuthGuard';
import AuthPage from '../pages/auth/index';
import { takePendingSignIn } from 'lib/authHub/pkce';
import { takeSwitchAccount } from 'lib/authHub/signInFlow';
import { peekReturnTo, saveReturnTo } from '@utils/returnTo';
import {
  markSignInOffered,
  markAutoSwitched,
  peekHandOff,
  saveHandOff,
  wasSignInOffered,
  wasAutoSwitched,
} from '@utils/yomaLink';

// Shaped like a hand-off the worker signs: a 43-character base64url ysig, yexp an hour ahead.
const HAND_OFF = { yref: 'pu-1', ysig: 'Ab9_-'.repeat(8) + 'xyz', yexp: String(Math.floor(Date.now() / 1000) + 3600) };
const ENTITY = '/entities/did:ixo:entity:abc';
const OLD_DID = 'did:ixo:ixo1old';
const NEW_DID = 'did:ixo:ixo1new';
const SWITCHING = 'Switching to your Yoma account';
const NOT_RIGHT = 'Not the right account';
const WELCOME = 'Welcome from Yoma';

let browser: FakeBrowser;
let auth: AuthContextType;

function Probe() {
  auth = useAuth();
  return null;
}

/** A fresh page load of `path` in this tab: the app's root providers around `page`. */
async function load(path: string, page: ReactElement = createElement(Probe)): Promise<Rendered> {
  const url = new URL(path, 'https://jambo.test');
  browser.window.location.href = url.href;
  browser.window.location.pathname = url.pathname;
  browser.window.location.search = url.search;
  mocks.router.asPath = url.pathname + url.search;
  mocks.router.pathname = url.pathname.startsWith('/entities/') ? '/entities/[entityId]' : url.pathname;
  return render(createElement(AuthProvider, null, createElement(YomaLinkProvider, null, createElement(Probe), page)));
}

/** The hub hands back a session (what /auth/callback does), then the tree reacts. */
async function signIn(did: string, authProvider: string | null) {
  await act(async () =>
    auth.loginWithAuthHub({
      address: did.split(':')[2],
      did,
      displayName: null,
      email: null,
      authProvider,
      sessionMnemonic: 'session words',
      sessionAuthenticatorId: '1',
      edSigningMnemonic: null,
      matrixMnemonic: null,
      matrixUserId: null,
      matrixRoomId: null,
    }),
  );
  await settle();
}

/** Lets a logout's awaited clean-up finish (it ends by setting location.href). */
async function finishLogout() {
  for (let i = 0; i < 3; i += 1) await settle();
}

beforeEach(() => {
  browser = installFakeBrowser('https://jambo.test/');
  const target = browser.window as unknown as Record<string, unknown>;
  addWindowEvents(browser);
  (target.location as Record<string, unknown>).replace = (next: string) => {
    browser.window.location.href = new URL(next, 'https://jambo.test').href;
  };
  mocks.yoma = true;
  mocks.status = { email: null, yomaId: null, contact: null };
  mocks.bound = { email: null, yomaId: null, contact: null };
  mocks.getLinkStatus.mockReset().mockImplementation(async () => mocks.status);
  mocks.bindLink.mockReset().mockImplementation(async () => mocks.bound);
  // The worker confirms the hand-off unless a test says otherwise.
  mocks.verifyHandOff.mockReset().mockResolvedValue(true);
  mocks.successToast.mockReset();
  mocks.router.replace.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('not signed in, arriving from Yoma', () => {
  it('welcome dialog, "Continue with Yoma", a new account (PIN at the hub) lands on the opportunity and links', async () => {
    // The worker's redirect: the provider keeps the hand-off and strips it from the address.
    const redirect = `${ENTITY}?yref=pu-1&ysig=${HAND_OFF.ysig}&yexp=${HAND_OFF.yexp}`;
    await load(redirect, createElement(AuthGuard, null, 'opportunity'));
    expect(peekHandOff()).toEqual(HAND_OFF);
    expect(browser.window.history.replaceState).toHaveBeenCalledWith(null, '', ENTITY);
    // AuthGuard saved the deep link (Next's own address, still with the
    // hand-off: taken again, unchanged, on landing) and sent the visitor to /auth.
    expect(mocks.router.replace).toHaveBeenCalledWith('/auth');
    expect(peekReturnTo()).toBe(redirect);

    const page = await load('/auth', createElement(AuthPage));
    await settle();
    // Nothing starts by itself: the welcome dialog explains what comes next.
    expect(page.text()).toContain(WELCOME);
    expect(browser.window.location.href).toBe('https://jambo.test/auth');
    await act(async () => page.button('Continue with Yoma').props.onClick());
    await settle();
    const hub = new URL(browser.window.location.href);
    expect(hub.pathname).toBe('/api/auth/login');
    expect(hub.searchParams.get('sso_provider')).toBe('yoma');
    expect(hub.searchParams.has('prompt')).toBe(false);
    // The deep link goes with the sign-in, so it survives the hub (a new account sets its PIN there first).
    expect(takePendingSignIn(hub.searchParams.get('state'))?.returnTo).toBe(redirect);

    // Back from the hub on the opportunity: a new account, bound with the hand-off, matches.
    mocks.bound = { email: 'e', yomaId: 'pu-1', contact: 'email' };
    await load(redirect);
    expect(peekHandOff()).toEqual(HAND_OFF);
    expect(wasSignInOffered(HAND_OFF)).toBe(true);
    await signIn(NEW_DID, 'yoma');
    expect(mocks.bindLink).toHaveBeenCalledWith(NEW_DID, { authProvider: 'yoma', handOff: HAND_OFF });
    expect(mocks.successToast).toHaveBeenCalledWith('Yoma account connected');
    expect(peekHandOff()).toBeNull();
    expect(wasSignInOffered(HAND_OFF)).toBe(false);
    expect(mocks.verifyHandOff).not.toHaveBeenCalled();
  });

  it('"Not now", then the page\'s button later: lands on the opportunity and links', async () => {
    const redirect = `${ENTITY}?yref=pu-1&ysig=${HAND_OFF.ysig}&yexp=${HAND_OFF.yexp}`;
    await load(redirect, createElement(AuthGuard, null, 'opportunity'));

    const page = await load('/auth', createElement(AuthPage));
    await settle();
    await act(async () => page.button('Not now').props.onClick());
    expect(page.text()).not.toContain(WELCOME);
    expect(page.text()).toContain('joining from Yoma');
    expect(peekHandOff()).toEqual(HAND_OFF);

    await act(async () => page.button('Login with Yoma').props.onClick());
    await settle();
    const hub = new URL(browser.window.location.href);
    expect(hub.pathname).toBe('/api/auth/login');
    expect(hub.searchParams.has('prompt')).toBe(false);
    expect(takePendingSignIn(hub.searchParams.get('state'))?.returnTo).toBe(redirect);

    mocks.bound = { email: 'e', yomaId: 'pu-1', contact: 'email' };
    await load(redirect);
    await signIn(NEW_DID, 'yoma');
    expect(mocks.successToast).toHaveBeenCalledWith('Yoma account connected');
    expect(peekHandOff()).toBeNull();
  });

  it('signed in as someone else after "Continue": the choice, never an automatic switch', async () => {
    saveHandOff(HAND_OFF);
    saveReturnTo(ENTITY);
    const page = await load('/auth', createElement(AuthPage));
    await settle();
    await act(async () => page.button('Continue with Yoma').props.onClick());
    await settle();

    mocks.status = { email: 'e', yomaId: 'pu-OTHER', contact: 'email' };
    const after = await load(ENTITY);
    await signIn(OLD_DID, 'yoma');
    expect(after.text()).toContain(NOT_RIGHT);
    expect(after.text()).not.toContain(SWITCHING);
    expect(mocks.verifyHandOff).not.toHaveBeenCalled();
  });
});

describe('signed in as a different account (a session older than the click on Yoma)', () => {
  for (const oldProvider of ['yoma', 'workos']) {
    it(`a hand-off the worker confirms switches by itself (old ${oldProvider} account): local sign-out only, then /auth signs the Yoma account in`, async () => {
      saveHandOff(HAND_OFF);
      mocks.status = { email: 'e', yomaId: 'pu-OTHER', contact: 'email' };
      const page = await load(ENTITY);
      await signIn(OLD_DID, oldProvider);
      // Asked only now, at the mismatch, with the hand-off exactly as captured.
      expect(mocks.verifyHandOff).toHaveBeenCalledTimes(1);
      expect(mocks.verifyHandOff).toHaveBeenCalledWith(OLD_DID, HAND_OFF);

      expect(page.text()).toContain(SWITCHING);
      expect(page.text()).not.toContain(NOT_RIGHT);
      expect(wasAutoSwitched(HAND_OFF)).toBe(true);
      await finishLogout();
      // Not through the hub or Yoma, and no "switch account" (prompt=login) marker.
      expect(browser.window.location.href).toBe('/auth');
      expect(takeSwitchAccount()).toBeNull();
      // The deep link and the hand-off are kept for the next sign-in.
      expect(peekReturnTo()).toBe(ENTITY);
      expect(peekHandOff()).toEqual(HAND_OFF);

      // /auth: the automatic Yoma sign-in (explained by "Switching…", so no welcome dialog), default prompt, deep link kept with it.
      const authPage = await load('/auth', createElement(AuthPage));
      await settle();
      expect(authPage.text()).not.toContain(WELCOME);
      const hub = new URL(browser.window.location.href);
      expect(hub.searchParams.get('sso_provider')).toBe('yoma');
      expect(hub.searchParams.has('prompt')).toBe(false);
      expect(takePendingSignIn(hub.searchParams.get('state'))?.returnTo).toBe(ENTITY);

      // Back on the opportunity as the right account: the friendly toast, everything cleared.
      mocks.status = { email: null, yomaId: null, contact: null };
      mocks.bound = { email: 'e2', yomaId: 'pu-1', contact: 'email' };
      const after = await load(ENTITY);
      await signIn(NEW_DID, 'yoma');
      expect(mocks.bindLink).toHaveBeenCalledWith(NEW_DID, { authProvider: 'yoma', handOff: HAND_OFF });
      expect(mocks.successToast).toHaveBeenCalledWith("You're now signed in with your Yoma account");
      expect(after.text()).not.toContain(NOT_RIGHT);
      expect(peekHandOff()).toBeNull();
      expect(wasAutoSwitched(HAND_OFF)).toBe(false);
      expect(wasSignInOffered(HAND_OFF)).toBe(false);
    });
  }

  for (const [label, answer] of [
    ['answers valid: false', async () => false],
    ['cannot be reached, times out or has no verify route yet (404)', async () => false],
    [
      'check throws (never expected: verifyHandOff answers false itself)',
      async () => {
        throw new Error('boom');
      },
    ],
  ] as const) {
    it(`a signed-looking hand-off the worker ${label}: the choice, session kept`, async () => {
      mocks.verifyHandOff.mockImplementation(answer);
      saveHandOff(HAND_OFF);
      mocks.status = { email: 'e', yomaId: 'pu-OTHER', contact: 'email' };
      const page = await load(ENTITY);
      await signIn(OLD_DID, 'yoma');
      await finishLogout();
      expect(mocks.verifyHandOff).toHaveBeenCalledTimes(1);
      expect(page.text()).toContain(NOT_RIGHT);
      expect(page.text()).not.toContain(SWITCHING);
      expect(auth.isLoggedIn).toBe(true);
      expect(browser.window.location.href).toBe('https://jambo.test' + ENTITY);
      expect(wasAutoSwitched(HAND_OFF)).toBe(false);
    });
  }

  it('an old account that is linked to no Yoma profile switches as well', async () => {
    saveHandOff(HAND_OFF);
    mocks.status = { email: 'e', yomaId: null, contact: 'email' };
    const page = await load(ENTITY);
    await signIn(OLD_DID, 'yoma');
    expect(page.text()).toContain(SWITCHING);
  });

  for (const [label, handOff] of [
    ['an unsigned (yref alone)', { yref: 'pu-1', ysig: null, yexp: null }],
    ['a crafted-signature', { ...HAND_OFF, ysig: 'forged' }],
    ['an expired', { ...HAND_OFF, yexp: String(Math.floor(Date.now() / 1000) - 1) }],
    ['a far-future', { ...HAND_OFF, yexp: '9999999999' }],
  ] as const) {
    it(`${label} hand-off never signs anyone out by itself: the choice, session kept`, async () => {
      saveHandOff(handOff);
      mocks.status = { email: 'e', yomaId: 'pu-OTHER', contact: 'email' };
      const page = await load(ENTITY);
      await signIn(OLD_DID, 'yoma');
      await finishLogout();
      expect(page.text()).toContain(NOT_RIGHT);
      expect(page.text()).not.toContain(SWITCHING);
      expect(auth.isLoggedIn).toBe(true);
      expect(browser.window.location.href).toBe('https://jambo.test' + ENTITY);
      expect(wasAutoSwitched(handOff)).toBe(false);
      // The cheap shape check stops it before any call to the worker.
      expect(mocks.verifyHandOff).not.toHaveBeenCalled();
    });
  }

  it('a crafted link through the worker route, signed in: captured, but only the choice', async () => {
    mocks.status = { email: 'e', yomaId: 'pu-OTHER', contact: 'email' };
    const page = await load(`${ENTITY}?yref=someone-else`);
    await signIn(OLD_DID, 'workos');
    await finishLogout();
    expect(peekHandOff()).toEqual({ yref: 'someone-else', ysig: null, yexp: null });
    expect(page.text()).toContain(NOT_RIGHT);
    expect(auth.isLoggedIn).toBe(true);
    expect(mocks.verifyHandOff).not.toHaveBeenCalled();
  });

  it('no Yoma sign-in configured: the choice, as before', async () => {
    mocks.yoma = false;
    saveHandOff(HAND_OFF);
    mocks.status = { email: 'e', yomaId: 'pu-OTHER', contact: 'email' };
    const page = await load(ENTITY);
    await signIn(OLD_DID, 'yoma');
    expect(page.text()).toContain(NOT_RIGHT);
    expect(page.text()).not.toContain(SWITCHING);
  });
});

describe('still the wrong account after the sign-in this hand-off offered: the choice, never a loop', () => {
  async function wrongAfterAutoSignIn(): Promise<Rendered> {
    saveHandOff(HAND_OFF);
    saveReturnTo(ENTITY);
    markSignInOffered(HAND_OFF);
    mocks.status = { email: 'e', yomaId: 'pu-OTHER', contact: 'email' };
    const page = await load(ENTITY);
    await signIn(OLD_DID, 'yoma');
    return page;
  }

  it('shows "Not the right account" with both buttons, and does not switch', async () => {
    const page = await wrongAfterAutoSignIn();
    expect(page.text()).toContain(NOT_RIGHT);
    // True both for another person's account and for the right person's account not linked to that Yoma profile.
    expect(page.text()).toContain("this account isn't connected to the Yoma account you came from");
    expect(page.text()).not.toContain('different account');
    expect(page.buttons()).toEqual(['Log out and switch account', 'Continue with this account']);
    expect(page.text()).not.toContain(SWITCHING);
    expect(wasAutoSwitched(HAND_OFF)).toBe(false);
    expect(mocks.verifyHandOff).not.toHaveBeenCalled();
  });

  it('also after one automatic switch (whatever started the sign-in)', async () => {
    saveHandOff(HAND_OFF);
    markAutoSwitched(HAND_OFF);
    mocks.status = { email: 'e', yomaId: 'pu-OTHER', contact: 'email' };
    const page = await load(ENTITY);
    await signIn(OLD_DID, 'yoma');
    expect(page.text()).toContain(NOT_RIGHT);
  });

  it('"Log out and switch account": hub and Yoma logout, then /auth asks Yoma for a fresh login (prompt=login)', async () => {
    const page = await wrongAfterAutoSignIn();
    await act(async () => page.button('Log out and switch account').props.onClick());
    await finishLogout();
    const logout = new URL(browser.window.location.href);
    expect(logout.pathname).toBe('/api/auth/logout');
    expect(logout.searchParams.get('sso_provider')).toBe('yoma');
    expect(peekReturnTo()).toBe(ENTITY);
    expect(peekHandOff()).toEqual(HAND_OFF);

    await load('/auth', createElement(AuthPage));
    await settle();
    const hub = new URL(browser.window.location.href);
    expect(hub.pathname).toBe('/api/auth/login');
    expect(hub.searchParams.get('prompt')).toBe('login');
    expect(takePendingSignIn(hub.searchParams.get('state'))?.returnTo).toBe(ENTITY);
  });

  it('"Continue with this account": the hand-off and its markers are dropped', async () => {
    const page = await wrongAfterAutoSignIn();
    await act(async () => page.button('Continue with this account').props.onClick());
    expect(page.text()).not.toContain(NOT_RIGHT);
    expect(peekHandOff()).toBeNull();
    expect(wasSignInOffered(HAND_OFF)).toBe(false);
  });
});

describe('unchanged around it', () => {
  it('the right account already signed in: "Yoma account connected", no switch', async () => {
    saveHandOff(HAND_OFF);
    mocks.status = { email: 'e', yomaId: 'pu-1', contact: 'email' };
    const page = await load(ENTITY);
    await signIn(OLD_DID, 'yoma');
    expect(mocks.successToast).toHaveBeenCalledWith('Yoma account connected');
    expect(page.text()).not.toContain(SWITCHING);
    expect(peekHandOff()).toBeNull();
  });

  it('a clean logout clears the deep link, the hand-off and its markers', async () => {
    saveHandOff(HAND_OFF);
    markSignInOffered(HAND_OFF);
    markAutoSwitched(HAND_OFF);
    mocks.status = { email: 'e', yomaId: null, contact: 'email' };
    await load('/settings');
    await signIn(OLD_DID, 'workos');
    saveReturnTo(ENTITY);
    await act(async () => {
      void auth.logout();
    });
    await finishLogout();
    expect(peekReturnTo()).toBeNull();
    expect(peekHandOff()).toBeNull();
    expect(wasSignInOffered(HAND_OFF)).toBe(false);
    expect(wasAutoSwitched(HAND_OFF)).toBe(false);
    expect(browser.window.location.href).toBe('/ixo');
  });

  it('a phone-only Yoma account that is not linked re-binds once per session', async () => {
    mocks.status = { email: null, yomaId: null, contact: 'phone' };
    mocks.bound = { email: null, yomaId: null, contact: 'phone' };
    await load('/');
    await signIn(OLD_DID, 'yoma');
    expect(mocks.bindLink).toHaveBeenCalledTimes(1);
    // Next page load in the same session: no second bind.
    await load('/');
    await signIn(OLD_DID, 'yoma');
    expect(mocks.bindLink).toHaveBeenCalledTimes(1);
  });
});
