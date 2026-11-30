/**
 * Component tests for the sign-in pages (pages/auth/index.tsx and
 * pages/ixo.tsx). They live here because every file under pages/ is a route.
 */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeBrowser, type FakeBrowser } from './testing/fakeBrowser';
import { act, addWindowEvents, render, settle } from './testing/render';

const flags = vi.hoisted(() => {
  // Yoma's direct sign-in, as on staging (read by ./config at import).
  process.env.NEXT_PUBLIC_AUTH_HUB_SSO_PROVIDER = 'yoma';
  return {
    yoma: true,
    auth: { isLoading: false, isLoggedIn: false },
    query: {} as Record<string, string>,
    failStart: false,
    starts: [] as { options: unknown; url: string }[],
  };
});

vi.mock('next/router', () => ({
  useRouter: () => ({ isReady: true, query: flags.query, pathname: '/auth', push: vi.fn() }),
}));
vi.mock('next/link', () => ({ default: (props: { children: unknown }) => props.children }));
vi.mock('@hooks/useAuth', () => ({ useAuth: () => flags.auth }));
vi.mock('@components/GuestGuard', () => ({
  default: (props: { children: unknown }) => (flags.auth.isLoading || flags.auth.isLoggedIn ? null : props.children),
}));
vi.mock('@components/Icons/icons', () => ({ LogInIcon: () => null }));
vi.mock('lib/authHub/redirect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./redirect')>();
  return {
    ...actual,
    get YOMA_SSO_AVAILABLE() {
      return flags.yoma;
    },
    // The real sign-in start (state, PKCE, the deep link kept with it), without leaving the page.
    loginViaAuthHub: async (options?: Parameters<typeof actual.loginViaAuthHub>[0]) => {
      if (flags.failStart) throw new Error('no WebCrypto');
      flags.starts.push({ options, url: await actual.prepareAuthHubLogin(options) });
    },
  };
});

import AuthPage from '../../pages/auth/index';
import IxoSignInPage from '../../pages/ixo';
import { markSwitchAccount } from './signInFlow';
import { takePendingSignIn } from './pkce';
import { markAutoSignInStarted, saveHandOff, wasAutoSignInStarted } from '@utils/yomaLink';
import { saveReturnTo } from '@utils/returnTo';

// Shaped like a hand-off the worker signs: a 43-character base64url ysig, yexp an hour ahead.
const HAND_OFF = { yref: 'pu-1', ysig: 'Ab9_-'.repeat(8) + 'xyz', yexp: String(Math.floor(Date.now() / 1000) + 3600) };
const DEEP_LINK = '/entities/did:ixo:entity:abc';
const AUTO_LINE = 'Signing you in with your Yoma account';

let browser: FakeBrowser;
let fire: (type: string, event: unknown) => void;
beforeEach(() => {
  browser = installFakeBrowser('https://jambo.test/auth');
  fire = addWindowEvents(browser);
  flags.yoma = true;
  flags.auth = { isLoading: false, isLoggedIn: false };
  flags.query = {};
  flags.failStart = false;
  flags.starts = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** Arrived from Yoma, not signed in: AuthGuard saved the opportunity and the provider kept the hand-off. */
function arriveFromYoma() {
  saveReturnTo(DEEP_LINK);
  saveHandOff(HAND_OFF);
}

function query(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

describe('/auth signs in by itself for a hand-off from Yoma', () => {
  it('starts one default Yoma sign-in (no forced prompt=login), keeping the deep link with it', async () => {
    arriveFromYoma();
    const page = await render(createElement(AuthPage));

    expect(flags.starts).toHaveLength(1);
    expect(flags.starts[0].options).toBeUndefined();
    const params = query(flags.starts[0].url);
    expect(params.get('sso_provider')).toBe('yoma');
    expect(params.has('prompt')).toBe(false);
    expect(wasAutoSignInStarted(HAND_OFF)).toBe(true);
    // The calm line stands where the button would be.
    expect(page.text()).toContain(AUTO_LINE);
    expect(page.buttons()).toEqual([]);
    // The deep link travels with the sign-in (it survives a hub PIN setup and a finish in another tab).
    expect(takePendingSignIn(params.get('state'))?.returnTo).toBe(DEEP_LINK);
  });

  it('waits for the session state, and never starts for someone already signed in', async () => {
    arriveFromYoma();
    flags.auth = { isLoading: true, isLoggedIn: false };
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);

    flags.auth = { isLoading: false, isLoggedIn: true };
    await act(async () => page.renderer.update(createElement(AuthPage)));
    await settle();
    expect(flags.starts).toHaveLength(0);
    expect(wasAutoSignInStarted(HAND_OFF)).toBe(false);
  });

  it('starts once the session state is known to be signed out', async () => {
    arriveFromYoma();
    flags.auth = { isLoading: true, isLoggedIn: false };
    const page = await render(createElement(AuthPage));
    flags.auth = { isLoading: false, isLoggedIn: false };
    await act(async () => page.renderer.update(createElement(AuthPage)));
    await settle();
    expect(flags.starts).toHaveLength(1);
  });

  it("no hand-off: today's page, no automatic start", async () => {
    saveReturnTo(DEEP_LINK);
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
    expect(page.buttons()).toEqual(['Login with Yoma']);
    expect(page.text()).not.toContain(AUTO_LINE);
  });

  for (const [label, handOff] of [
    ['unsigned (yref alone)', { yref: 'pu-1', ysig: null, yexp: null }],
    ['crafted signature', { ...HAND_OFF, ysig: 'forged' }],
    ['expired', { ...HAND_OFF, yexp: String(Math.floor(Date.now() / 1000) - 1) }],
    ['expiry beyond what the worker signs', { ...HAND_OFF, yexp: '9999999999' }],
  ] as const) {
    it(`a ${label} hand-off: the button, no automatic start`, async () => {
      saveReturnTo(DEEP_LINK);
      saveHandOff(handOff);
      const page = await render(createElement(AuthPage));
      expect(flags.starts).toHaveLength(0);
      expect(page.buttons()).toEqual(['Login with Yoma']);
      // Still a Yoma arrival: the explanation stays.
      expect(page.text()).toContain('joining from Yoma');
    });
  }

  it('no Yoma sign-in configured: no automatic start', async () => {
    arriveFromYoma();
    flags.yoma = false;
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
    expect(page.buttons()).toEqual(['Sign in']);
  });

  it('/auth?error: the error and the button, no automatic start', async () => {
    arriveFromYoma();
    browser.window.location.search = '?error=access_denied';
    flags.query = { error: 'access_denied' };
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
    expect(page.text()).toContain("Sign-in didn't complete. Please try again.");
    expect(page.buttons()).toEqual(['Try Again']);
  });

  it('after the automatic start (a cancelled or failed sign-in, Try Again, a reload): the button, never again', async () => {
    arriveFromYoma();
    markAutoSignInStarted(HAND_OFF);
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
    expect(page.buttons()).toEqual(['Login with Yoma']);

    // The button still works, with the default options.
    await act(async () => page.button('Login with Yoma').props.onClick());
    await settle();
    expect(flags.starts).toHaveLength(1);
    expect(flags.starts[0].options).toBeUndefined();
  });

  it('a start that fails: the error and the button, no second start', async () => {
    arriveFromYoma();
    flags.failStart = true;
    const page = await render(createElement(AuthPage));
    expect(page.text()).toContain("Sign-in couldn't start in this browser.");
    expect(page.buttons()).toEqual(['Login with Yoma']);
    expect(page.button('Login with Yoma').props.disabled).toBe(false);

    flags.failStart = false;
    await act(async () => page.renderer.update(createElement(AuthPage)));
    await settle();
    expect(flags.starts).toHaveLength(0);
    // And a fresh visit of the page does not start either.
    page.renderer.unmount();
    await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
  });

  it('back-button restore from the back-forward cache: the button, enabled, no new start', async () => {
    arriveFromYoma();
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(1);
    await act(async () => fire('pageshow', { persisted: true }));
    expect(page.buttons()).toEqual(['Login with Yoma']);
    expect(page.button('Login with Yoma').props.disabled).toBe(false);
    expect(flags.starts).toHaveLength(1);
  });

  it('a newer hand-off starts fresh', async () => {
    arriveFromYoma();
    markAutoSignInStarted(HAND_OFF);
    saveHandOff({ ...HAND_OFF, yexp: String(Number(HAND_OFF.yexp) + 60) });
    await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(1);
  });

  it('"Log out and switch account" return wins: prompt=login, exactly as before, and only that start', async () => {
    arriveFromYoma();
    markSwitchAccount('yoma');
    await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(1);
    expect(flags.starts[0].options).toEqual({ ssoProvider: 'yoma', prompt: 'login' });
    expect(query(flags.starts[0].url).get('prompt')).toBe('login');
    expect(wasAutoSignInStarted(HAND_OFF)).toBe(false);
  });
});

describe('/ixo is unchanged', () => {
  it('never starts by itself, even with a hand-off waiting', async () => {
    arriveFromYoma();
    const page = await render(createElement(IxoSignInPage));
    expect(flags.starts).toHaveLength(0);
    expect(page.buttons().length).toBeGreaterThan(0);
  });
});
