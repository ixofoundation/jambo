/**
 * Component tests for the "Sign in with IXO" text button on /auth
 * (pages/auth/index.tsx): the hub's normal IXO login, under the main
 * "Login with Yoma" button, for people who signed up with IXO before. The
 * hand-off cases (the "Welcome from Yoma" dialog) are in ./authPage.test.ts.
 */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeBrowser, type FakeBrowser } from './testing/fakeBrowser';
import { act, addWindowEvents, render, settle } from './testing/render';

const flags = vi.hoisted(() => {
  // Yoma's direct sign-in, as on staging and production (read by ./config at import).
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
import { lastSignInPage } from './signInFlow';
import { completeAuthHubCallback } from './callback';
import { saveReturnTo } from '@utils/returnTo';

const DEEP_LINK = '/entities/did:ixo:entity:abc';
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

function query(url: string): URLSearchParams {
  return new URL(url).searchParams;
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

describe('/auth "Sign in with IXO": the hub\'s normal login, under the Yoma button', () => {
  it('a quiet text button right under the main one, which stays "Login with Yoma"', async () => {
    const page = await render(createElement(AuthPage));
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
    const ixo = page.button(IXO_BUTTON);
    expect(ixo.props.className).toBe('btn btn--text');
    expect(ixo.props.type).toBe('button');
    expect(ixo.props.style).toMatchObject({ alignSelf: 'center', minHeight: 44, fontSize: 14 });
    expect(flags.starts).toHaveLength(0);
  });

  it('starts the IXO sign-in as /ixo does: no sso_provider, organization_id or prompt; the deep link honoured after sign-in', async () => {
    saveReturnTo(DEEP_LINK);
    const page = await render(createElement(AuthPage));
    await tapIxo(page);

    expect(flags.starts).toHaveLength(1);
    expect(flags.starts[0].options).toEqual({ viaYoma: false });
    const params = query(flags.starts[0].url);
    expect(params.has('sso_provider')).toBe(false);
    expect(params.has('organization_id')).toBe(false);
    expect(params.has('prompt')).toBe(false);
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('hide_mnemonic')).toBe('true');
    // Both buttons wait while the page leaves; "Try again" comes back to /auth, where both choices are.
    expect(page.button('Redirecting').props.disabled).toBe(true);
    expect(page.button(IXO_BUTTON).props.disabled).toBe(true);
    expect(lastSignInPage()).toBe('/auth');

    const result = await finishAtCallback(flags.starts[0].url);
    expect(result).toMatchObject({ kind: 'session', returnTo: DEEP_LINK });
  });

  it('the main button still starts the Yoma sign-in', async () => {
    const page = await render(createElement(AuthPage));
    await act(async () => page.button(PAGE_BUTTON).props.onClick());
    await act(async () => {
      await vi.waitFor(() => expect(flags.starts).toHaveLength(1));
    });
    expect(query(flags.starts[0].url).get('sso_provider')).toBe('yoma');
  });

  it('back-button restore from the back-forward cache: both buttons enabled again', async () => {
    const page = await render(createElement(AuthPage));
    await tapIxo(page);
    await act(async () => fire('pageshow', { persisted: true }));
    expect(page.buttons()).toEqual([PAGE_BUTTON, IXO_BUTTON]);
    expect(page.button(PAGE_BUTTON).props.disabled).toBe(false);
    expect(page.button(IXO_BUTTON).props.disabled).toBe(false);
    expect(flags.starts).toHaveLength(1);
  });

  it('a start that fails: the error, and the buttons enabled again', async () => {
    flags.failStart = true;
    const page = await render(createElement(AuthPage));
    await act(async () => page.button(IXO_BUTTON).props.onClick());
    await settle();
    expect(page.text()).toContain("Sign-in couldn't start in this browser.");
    expect(page.button(IXO_BUTTON).props.disabled).toBe(false);
    expect(page.button(PAGE_BUTTON).props.disabled).toBe(false);
  });

  it('after a failed sign-in (/auth?error): shown under "Try Again"', async () => {
    browser.window.location.search = '?error=access_denied';
    flags.query = { error: 'access_denied' };
    const page = await render(createElement(AuthPage));
    expect(page.buttons()).toEqual(['Try Again', IXO_BUTTON]);
  });

  it('no Yoma sign-in configured: not shown, the main button already is the IXO sign-in', async () => {
    flags.yoma = false;
    const page = await render(createElement(AuthPage));
    expect(page.buttons()).toEqual(['Sign in']);
  });
});
