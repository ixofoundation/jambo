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
import { completeAuthHubCallback } from './callback';
import {
  markAutoSwitched,
  markSignInOffered,
  mismatchAction,
  peekHandOff,
  saveHandOff,
  wasSignInOffered,
} from '@utils/yomaLink';
import { saveReturnTo } from '@utils/returnTo';

// Shaped like a hand-off the worker signs: a 43-character base64url ysig, yexp an hour ahead.
const HAND_OFF = { yref: 'pu-1', ysig: 'Ab9_-'.repeat(8) + 'xyz', yexp: String(Math.floor(Date.now() / 1000) + 3600) };
const DEEP_LINK = '/entities/did:ixo:entity:abc';
const AUTO_LINE = 'Signing you in with your Yoma account';
const WELCOME = 'Welcome from Yoma';
const PAGE_BUTTON = 'Login with Yoma';
const IXO_BUTTON = 'Sign in with IXO';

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

describe('/auth welcomes a hand-off from Yoma, and starts nothing without a click', () => {
  it('shows the welcome dialog over the page, and starts no sign-in by itself', async () => {
    arriveFromYoma();
    const page = await render(createElement(AuthPage));

    expect(flags.starts).toHaveLength(0);
    expect(page.text()).toContain(WELCOME);
    expect(page.text()).toContain('choose a PIN');
    expect(page.text()).not.toContain(AUTO_LINE);
    // The page's own button stays under the dialog; the dialog's two choices come after it.
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON, 'Continue with Yoma', 'Not now']);
    expect(wasSignInOffered(HAND_OFF)).toBe(true);
    // An accessible modal dialog, named and described by its own text.
    const dialog = page.renderer.root.find((node) => node.props.role === 'dialog');
    expect(dialog.props['aria-modal']).toBe('true');
    const title = page.renderer.root.find((node) => node.props.id === dialog.props['aria-labelledby']);
    expect(title.children).toEqual([WELCOME]);
    expect(page.renderer.root.findAll((node) => node.props.id === dialog.props['aria-describedby'])).toHaveLength(1);
  });

  it('"Continue with Yoma": one default Yoma sign-in (no forced prompt=login), the deep link kept with it', async () => {
    arriveFromYoma();
    const page = await render(createElement(AuthPage));
    await act(async () => page.button('Continue with Yoma').props.onClick());
    await settle();

    expect(flags.starts).toHaveLength(1);
    expect(flags.starts[0].options).toBeUndefined();
    const params = query(flags.starts[0].url);
    expect(params.get('sso_provider')).toBe('yoma');
    expect(params.has('prompt')).toBe(false);
    // The redirecting state: both choices disabled while the page leaves.
    expect(page.button('Opening Yoma').props.disabled).toBe(true);
    expect(page.button('Not now').props.disabled).toBe(true);
    // The deep link travels with the sign-in (it survives a hub PIN setup and a finish in another tab).
    expect(takePendingSignIn(params.get('state'))?.returnTo).toBe(DEEP_LINK);
  });

  for (const [label, close] of [
    ['"Not now"', async (page: Awaited<ReturnType<typeof render>>) => page.button('Not now').props.onClick()],
    ['Escape', async () => fire('keydown', { key: 'Escape' })],
  ] as const) {
    it(`${label}: the normal page with its button and the Yoma line; the button then signs in as Continue would`, async () => {
      arriveFromYoma();
      const page = await render(createElement(AuthPage));
      await act(async () => close(page));
      await settle();

      expect(page.text()).not.toContain(WELCOME);
      expect(page.text()).toContain('joining from Yoma');
      expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
      expect(flags.starts).toHaveLength(0);

      await act(async () => page.button(PAGE_BUTTON).props.onClick());
      await settle();
      expect(flags.starts).toHaveLength(1);
      expect(flags.starts[0].options).toBeUndefined();
      expect(takePendingSignIn(query(flags.starts[0].url).get('state'))?.returnTo).toBe(DEEP_LINK);
    });
  }

  it('once per hand-off in this tab: not again on a reload, a cancelled sign-in or a return to the page', async () => {
    arriveFromYoma();
    const first = await render(createElement(AuthPage));
    await act(async () => first.button('Not now').props.onClick());
    first.renderer.unmount();

    const again = await render(createElement(AuthPage));
    expect(again.text()).not.toContain(WELCOME);
    expect(again.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
    expect(flags.starts).toHaveLength(0);
  });

  it('waits for the session state, and never shows for someone already signed in', async () => {
    arriveFromYoma();
    flags.auth = { isLoading: true, isLoggedIn: false };
    const page = await render(createElement(AuthPage));
    expect(wasSignInOffered(HAND_OFF)).toBe(false);

    flags.auth = { isLoading: false, isLoggedIn: true };
    await act(async () => page.renderer.update(createElement(AuthPage)));
    await settle();
    expect(flags.starts).toHaveLength(0);
    expect(wasSignInOffered(HAND_OFF)).toBe(false);
  });

  it('shows once the session state is known to be signed out', async () => {
    arriveFromYoma();
    flags.auth = { isLoading: true, isLoggedIn: false };
    const page = await render(createElement(AuthPage));
    flags.auth = { isLoading: false, isLoggedIn: false };
    await act(async () => page.renderer.update(createElement(AuthPage)));
    await settle();
    expect(page.text()).toContain(WELCOME);
    expect(flags.starts).toHaveLength(0);
  });

  it("no hand-off: today's page, no dialog", async () => {
    saveReturnTo(DEEP_LINK);
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
    expect(page.text()).not.toContain(WELCOME);
    expect(page.text()).not.toContain(AUTO_LINE);
  });

  for (const [label, handOff] of [
    ['unsigned (yref alone)', { yref: 'pu-1', ysig: null, yexp: null }],
    ['crafted signature', { ...HAND_OFF, ysig: 'forged' }],
    ['expired', { ...HAND_OFF, yexp: String(Math.floor(Date.now() / 1000) - 1) }],
    ['expiry beyond what the worker signs', { ...HAND_OFF, yexp: '9999999999' }],
  ] as const) {
    it(`a ${label} hand-off: the welcome dialog too (it needs a click), never a start by itself`, async () => {
      saveReturnTo(DEEP_LINK);
      saveHandOff(handOff);
      const page = await render(createElement(AuthPage));
      expect(flags.starts).toHaveLength(0);
      expect(page.text()).toContain(WELCOME);
    });
  }

  it('no Yoma sign-in configured: no dialog, the email line and button as before', async () => {
    arriveFromYoma();
    flags.yoma = false;
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
    expect(page.text()).not.toContain(WELCOME);
    expect(page.buttons()).toEqual(['Sign in']);
  });

  it('/auth?error: the error and the button, no dialog', async () => {
    arriveFromYoma();
    browser.window.location.search = '?error=access_denied';
    flags.query = { error: 'access_denied' };
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
    expect(page.text()).not.toContain(WELCOME);
    expect(page.text()).toContain("Sign-in didn't complete. Please try again.");
    expect(page.buttons()).toEqual(['Try Again', IXO_BUTTON]);
  });

  it('"Continue" that fails to start: the dialog closes, the error and the button, and it does not come back', async () => {
    arriveFromYoma();
    flags.failStart = true;
    const page = await render(createElement(AuthPage));
    await act(async () => page.button('Continue with Yoma').props.onClick());
    await settle();
    expect(page.text()).not.toContain(WELCOME);
    expect(page.text()).toContain("Sign-in couldn't start in this browser.");
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
    expect(page.button(PAGE_BUTTON).props.disabled).toBe(false);

    flags.failStart = false;
    page.renderer.unmount();
    const again = await render(createElement(AuthPage));
    expect(again.text()).not.toContain(WELCOME);
    expect(flags.starts).toHaveLength(0);
  });

  it('back-button restore from the back-forward cache: the page with its button, enabled, no dialog', async () => {
    arriveFromYoma();
    const page = await render(createElement(AuthPage));
    await act(async () => page.button('Continue with Yoma').props.onClick());
    await settle();
    expect(flags.starts).toHaveLength(1);
    await act(async () => fire('pageshow', { persisted: true }));
    expect(page.text()).not.toContain(WELCOME);
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
    expect(page.button(PAGE_BUTTON).props.disabled).toBe(false);
    expect(flags.starts).toHaveLength(1);
  });

  it('a newer hand-off is welcomed afresh', async () => {
    arriveFromYoma();
    markSignInOffered(HAND_OFF);
    saveHandOff({ ...HAND_OFF, yexp: String(Number(HAND_OFF.yexp) + 60) });
    const page = await render(createElement(AuthPage));
    expect(page.text()).toContain(WELCOME);
  });

  it('"Log out and switch account" return wins: prompt=login, exactly as before, no dialog', async () => {
    arriveFromYoma();
    markSwitchAccount('yoma');
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(1);
    expect(flags.starts[0].options).toEqual({ ssoProvider: 'yoma', prompt: 'login' });
    expect(query(flags.starts[0].url).get('prompt')).toBe('login');
    expect(page.text()).not.toContain(WELCOME);
    expect(wasSignInOffered(HAND_OFF)).toBe(false);
  });
});

describe('/auth right after an automatic account switch: signs in by itself, no dialog', () => {
  it('starts one default Yoma sign-in with the deep link, the calm line where the button would be', async () => {
    arriveFromYoma();
    markAutoSwitched(HAND_OFF);
    const page = await render(createElement(AuthPage));

    expect(flags.starts).toHaveLength(1);
    expect(flags.starts[0].options).toBeUndefined();
    const params = query(flags.starts[0].url);
    expect(params.get('sso_provider')).toBe('yoma');
    expect(params.has('prompt')).toBe(false);
    expect(page.text()).toContain(AUTO_LINE);
    expect(page.text()).not.toContain(WELCOME);
    expect(page.buttons()).toEqual([]);
    expect(takePendingSignIn(params.get('state'))?.returnTo).toBe(DEEP_LINK);
  });

  it('only once: after a cancelled or failed sign-in, the button', async () => {
    arriveFromYoma();
    markAutoSwitched(HAND_OFF);
    markSignInOffered(HAND_OFF);
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
    expect(page.text()).not.toContain(WELCOME);
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
  });

  it('a start that fails: the error and the button, no second start', async () => {
    arriveFromYoma();
    markAutoSwitched(HAND_OFF);
    flags.failStart = true;
    const page = await render(createElement(AuthPage));
    expect(page.text()).toContain("Sign-in couldn't start in this browser.");
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
    flags.failStart = false;
    page.renderer.unmount();
    await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(0);
  });

  it('back-button restore: the button, enabled, no new start', async () => {
    arriveFromYoma();
    markAutoSwitched(HAND_OFF);
    const page = await render(createElement(AuthPage));
    expect(flags.starts).toHaveLength(1);
    await act(async () => fire('pageshow', { persisted: true }));
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
    expect(page.button(PAGE_BUTTON).props.disabled).toBe(false);
    expect(flags.starts).toHaveLength(1);
  });
});

describe('/auth "Sign in with IXO" with a Yoma hand-off (the rest: ./authPageIxoSignIn.test.ts)', () => {
  /** Back from the hub on /auth/callback for the sign-in just started; what the callback finishes with. */
  async function finishAtCallback(url: string) {
    const state = query(url).get('state') ?? '';
    browser.window.history.replaceState(null, '', `/auth/callback?code=c1&state=${encodeURIComponent(state)}`);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ address: 'ixo1abc', did: 'did:ixo:ixo1abc' }), { status: 200 })),
    );
    return completeAuthHubCallback();
  }

  /** Taps "Sign in with IXO" and waits for the start (its PKCE hash can take a macrotask under load). */
  async function tapIxo(page: Awaited<ReturnType<typeof render>>) {
    const before = flags.starts.length;
    await act(async () => page.button(IXO_BUTTON).props.onClick());
    await act(async () => {
      await vi.waitFor(() => expect(flags.starts.length).toBe(before + 1));
    });
    await settle();
  }

  it('with the welcome dialog closed ("Not now"): both buttons; an IXO sign-in keeps the hand-off and the deep link', async () => {
    arriveFromYoma();
    const page = await render(createElement(AuthPage));
    await act(async () => page.button('Not now').props.onClick());
    await settle();
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);

    await tapIxo(page);
    expect(flags.starts).toHaveLength(1);
    expect(flags.starts[0].options).toEqual({ viaYoma: false });
    expect(query(flags.starts[0].url).has('sso_provider')).toBe(false);
    // The hand-off stays, so the link check compares the account after sign-in, and a
    // mismatch gets the "Not the right account" choice, never an automatic switch.
    expect(peekHandOff()).toEqual(HAND_OFF);
    expect(mismatchAction(HAND_OFF, true)).toBe('ask');
    const result = await finishAtCallback(flags.starts[0].url);
    expect(result).toMatchObject({ kind: 'session', returnTo: DEEP_LINK });
  });

  it('a hand-off with no dialog shown (an error on the page): the IXO sign-in still counts as offered, so "Not the right account" follows', async () => {
    arriveFromYoma();
    browser.window.location.search = '?error=access_denied';
    flags.query = { error: 'access_denied' };
    const page = await render(createElement(AuthPage));
    expect(page.text()).not.toContain(WELCOME);
    expect(page.buttons()).toEqual(['Try Again', IXO_BUTTON]);
    expect(mismatchAction(HAND_OFF, true)).toBe('verify');

    await tapIxo(page);
    expect(flags.starts).toHaveLength(1);
    expect(peekHandOff()).toEqual(HAND_OFF);
    expect(mismatchAction(HAND_OFF, true)).toBe('ask');
  });

  it('not shown while the page signs in by itself after an automatic switch', async () => {
    arriveFromYoma();
    markAutoSwitched(HAND_OFF);
    const page = await render(createElement(AuthPage));
    expect(page.text()).toContain(AUTO_LINE);
    expect(page.buttons()).toEqual([]);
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
