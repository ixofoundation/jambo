import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeBrowser, type FakeBrowser } from 'lib/authHub/testing/fakeBrowser';
import {
  clearLinkState,
  clearYref,
  handOffFromQuery,
  isSignedHandOff,
  markAutoSignInStarted,
  markAutoSwitched,
  markHandOffBound,
  mismatchAction,
  peekHandOff,
  peekYref,
  saveHandOff,
  shouldAutoSignIn,
  shouldBind,
  takeHandOffFromUrl,
  wasAutoSignInStarted,
  wasAutoSwitched,
  wasHandOffBound,
} from './yomaLink';

const ENTRY = '/entities/[entityId]';
const DID = 'did:ixo:ixo1user';

let browser: FakeBrowser;
beforeEach(() => {
  browser = installFakeBrowser('https://jambo.test/');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('takeHandOffFromUrl', () => {
  it('takes all three, unchanged, from the worker redirect into the entity page', () => {
    const { handOff, cleaned } = takeHandOffFromUrl(
      'https://jambo.test/entities/did:ixo:entity:abc?yref=p-1&ysig=c2ln_-%2B%2F%3D&yexp=1795714015&tab=2#x',
      ENTRY,
    );
    expect(handOff).toEqual({ yref: 'p-1', ysig: 'c2ln_-+/=', yexp: '1795714015' });
    expect(cleaned).toBe('/entities/did:ixo:entity:abc?tab=2#x');
  });

  it('an older, unsigned link: yref alone', () => {
    expect(takeHandOffFromUrl('https://jambo.test/entities/e?yref=p-1', ENTRY).handOff).toEqual({
      yref: 'p-1',
      ysig: null,
      yexp: null,
    });
  });

  it('any other page: nothing taken, but all three stripped', () => {
    const { handOff, cleaned } = takeHandOffFromUrl(
      'https://jambo.test/settings?yref=p-2&ysig=s&yexp=1&a=b',
      '/settings',
    );
    expect(handOff).toBeNull();
    expect(cleaned).toBe('/settings?a=b');
  });

  it('a ysig/yexp without yref is no hand-off', () => {
    const { handOff, cleaned } = takeHandOffFromUrl('https://jambo.test/entities/e?ysig=s&yexp=1', ENTRY);
    expect(handOff).toBeNull();
    expect(cleaned).toBe('/entities/e');
  });

  it('a repeated parameter counts as absent', () => {
    expect(takeHandOffFromUrl('https://jambo.test/entities/e?yref=a&yref=b&ysig=s', ENTRY).handOff).toBeNull();
    expect(takeHandOffFromUrl('https://jambo.test/entities/e?yref=a&ysig=s&ysig=t', ENTRY).handOff).toEqual({
      yref: 'a',
      ysig: null,
      yexp: null,
    });
  });

  it('nothing to do without the parameters', () => {
    expect(takeHandOffFromUrl('https://jambo.test/entities/e?tab=1', ENTRY)).toEqual({ handOff: null, cleaned: null });
  });
});

describe('handOffFromQuery (Next router.query)', () => {
  it('ignores arrays and empty values', () => {
    expect(handOffFromQuery({ yref: ['a', 'b'], ysig: 's' })).toBeNull();
    expect(handOffFromQuery({ yref: 'a', ysig: '', yexp: ['1', '2'] })).toEqual({ yref: 'a', ysig: null, yexp: null });
  });
});

describe('stored hand-off', () => {
  it('a newer hand-off replaces the older one whole, never a mix', () => {
    saveHandOff({ yref: 'p-1', ysig: 'sig-1', yexp: '100' });
    saveHandOff({ yref: 'p-2', ysig: null, yexp: null });
    expect(peekHandOff()).toEqual({ yref: 'p-2', ysig: null, yexp: null });
    expect(peekYref()).toBe('p-2');
  });

  it('clearYref clears all three together', () => {
    saveHandOff({ yref: 'p-1', ysig: 'sig-1', yexp: '100' });
    clearYref();
    expect(peekHandOff()).toBeNull();
    expect(browser.sessionStorage.length).toBe(0);
  });

  it('keeps the same lifetime as before (a day)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    saveHandOff({ yref: 'p-1', ysig: 'sig-1', yexp: '100' });
    vi.setSystemTime(24 * 60 * 60 * 1000 + 1);
    expect(peekHandOff()).toBeNull();
  });
});

describe('hand-off sent with a bind', () => {
  it('is remembered for exactly this DID and this hand-off', () => {
    const handOff = { yref: 'p-1', ysig: 'sig-1', yexp: '100' };
    expect(wasHandOffBound(DID, handOff)).toBe(false);
    markHandOffBound(DID, handOff);
    expect(wasHandOffBound(DID, handOff)).toBe(true);
    expect(wasHandOffBound('did:ixo:ixo1other', handOff)).toBe(false);
    expect(wasHandOffBound(DID, { ...handOff, ysig: 'sig-2' })).toBe(false);
  });

  it('is forgotten on logout (clearLinkState)', () => {
    const handOff = { yref: 'p-1', ysig: null, yexp: null };
    markHandOffBound(DID, handOff);
    clearLinkState();
    expect(wasHandOffBound(DID, handOff)).toBe(false);
  });
});

describe('shouldBind', () => {
  const handOff = { yref: 'pu-1', ysig: 'sig', yexp: '1900000000' };
  const fresh = { handOff: null, handOffSent: false, checkedThisSession: false };

  it('binds a DID that never bound', () => {
    expect(shouldBind({ email: null, yomaId: null, contact: null }, fresh)).toBe(true);
  });

  it('does not bind an email-bound DID again without a hand-off', () => {
    expect(shouldBind({ email: 'a@example.com', yomaId: null, contact: 'email' }, fresh)).toBe(false);
  });

  it('binds an unmatched DID once with a new hand-off, not again after sending it', () => {
    const status = { email: 'a@example.com', yomaId: null, contact: 'email' as const };
    expect(shouldBind(status, { ...fresh, handOff })).toBe(true);
    expect(shouldBind(status, { ...fresh, handOff, handOffSent: true })).toBe(false);
  });

  it('re-binds an unlinked phone-only account once per session (the worker refreshes its phone)', () => {
    const status = { email: null, yomaId: null, contact: 'phone' as const };
    expect(shouldBind(status, fresh)).toBe(true);
    expect(shouldBind(status, { ...fresh, checkedThisSession: true })).toBe(false);
  });

  it('never re-binds a linked account', () => {
    expect(shouldBind({ email: null, yomaId: 'pu-1', contact: 'phone' }, fresh)).toBe(false);
    expect(shouldBind({ email: 'a@example.com', yomaId: 'pu-1', contact: 'email' }, { ...fresh, handOff })).toBe(false);
  });
});

describe('automatic sign-in and account-switch markers', () => {
  const handOff = { yref: 'pu-1', ysig: 'sig', yexp: '1900000000' };

  it('are kept per hand-off: a newer hand-off (any of the three changed) starts fresh', () => {
    expect(markAutoSignInStarted(handOff)).toBe(true);
    expect(markAutoSwitched(handOff)).toBe(true);
    expect(wasAutoSignInStarted(handOff)).toBe(true);
    expect(wasAutoSwitched(handOff)).toBe(true);
    for (const newer of [
      { ...handOff, yref: 'pu-2' },
      { ...handOff, ysig: 'sig2' },
      { ...handOff, yexp: '1900000001' },
      { ...handOff, ysig: null, yexp: null },
    ]) {
      expect(wasAutoSignInStarted(newer)).toBe(false);
      expect(wasAutoSwitched(newer)).toBe(false);
    }
  });

  it('are cleared with the hand-off (clearYref), and survive a switch-account logout (clearLinkState)', () => {
    saveHandOff(handOff);
    markAutoSignInStarted(handOff);
    markAutoSwitched(handOff);
    clearLinkState();
    expect(peekHandOff()).toEqual(handOff);
    expect(wasAutoSignInStarted(handOff)).toBe(true);
    expect(wasAutoSwitched(handOff)).toBe(true);
    clearYref();
    expect(browser.sessionStorage.length).toBe(0);
    expect(wasAutoSignInStarted(handOff)).toBe(false);
    expect(wasAutoSwitched(handOff)).toBe(false);
  });

  it('report false when storage refuses the write, so nothing automatic can repeat', () => {
    vi.spyOn(browser.sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(markAutoSignInStarted(handOff)).toBe(false);
    expect(markAutoSwitched(handOff)).toBe(false);
    expect(wasAutoSignInStarted(handOff)).toBe(false);
  });
});

/** A hand-off shaped like one the worker signs: a 43-character base64url ysig, yexp an hour ahead. */
function signedHandOff(yref = 'pu-1') {
  return { yref, ysig: 'Ab9_-'.repeat(8) + 'xyz', yexp: String(Math.floor(Date.now() / 1000) + 3600) };
}

describe('isSignedHandOff', () => {
  const NOW = 1_800_000_000;
  const ysig = 'Ab9_-'.repeat(8) + 'xyz';
  const at = (yexp: string | null, sig: string | null = ysig) => ({ yref: 'pu-1', ysig: sig, yexp });

  it("accepts the worker's shape: a 43-character base64url ysig and a yexp within its 24 hours", () => {
    expect(ysig).toHaveLength(43);
    expect(isSignedHandOff(at(String(NOW + 1)), NOW)).toBe(true);
    expect(isSignedHandOff(at(String(NOW + 24 * 3600)), NOW)).toBe(true);
  });

  it('refuses an unsigned hand-off (yref alone, or a missing half)', () => {
    expect(isSignedHandOff(at(null, null), NOW)).toBe(false);
    expect(isSignedHandOff(at(String(NOW + 60), null), NOW)).toBe(false);
    expect(isSignedHandOff(at(null), NOW)).toBe(false);
  });

  it('refuses an expired one, and one further ahead than the worker ever signs', () => {
    expect(isSignedHandOff(at(String(NOW)), NOW)).toBe(false);
    expect(isSignedHandOff(at(String(NOW - 1)), NOW)).toBe(false);
    expect(isSignedHandOff(at(String(NOW + 24 * 3600 + 5 * 60 + 1)), NOW)).toBe(false);
    expect(isSignedHandOff(at('9999999999'), NOW)).toBe(false);
  });

  it('refuses a crafted signature or expiry of the wrong shape', () => {
    for (const sig of [
      'sig',
      'anything',
      ysig.slice(1),
      ysig + 'A',
      ysig.slice(0, 42) + '=',
      ysig.slice(0, 42) + '+',
    ]) {
      expect(isSignedHandOff(at(String(NOW + 60), sig), NOW)).toBe(false);
    }
    for (const yexp of ['', 'soon', '1.8e9', '-1', ' 1800000060', '18000000600000']) {
      expect(isSignedHandOff(at(yexp), NOW)).toBe(false);
    }
  });
});

describe('shouldAutoSignIn', () => {
  const handOff = signedHandOff();
  const ready = { handOff, yomaSignInAvailable: true, hasError: false };

  it('starts for a waiting hand-off when Yoma sign-in is configured', () => {
    expect(shouldAutoSignIn(ready)).toBe(true);
  });

  it("never without a hand-off (today's page), without Yoma sign-in, or on a sign-in error", () => {
    expect(shouldAutoSignIn({ ...ready, handOff: null })).toBe(false);
    expect(shouldAutoSignIn({ ...ready, yomaSignInAvailable: false })).toBe(false);
    expect(shouldAutoSignIn({ ...ready, hasError: true })).toBe(false);
  });

  it('never for an unsigned, expired or crafted hand-off', () => {
    expect(shouldAutoSignIn({ ...ready, handOff: { yref: 'pu-1', ysig: null, yexp: null } })).toBe(false);
    expect(shouldAutoSignIn({ ...ready, handOff: { ...handOff, ysig: 'forged' } })).toBe(false);
    expect(shouldAutoSignIn({ ...ready, nowSeconds: Number(handOff.yexp) })).toBe(false);
  });

  it('once per hand-off: not again after it started (error, cancel, failed start, back button)', () => {
    markAutoSignInStarted(handOff);
    expect(shouldAutoSignIn(ready)).toBe(false);
    expect(shouldAutoSignIn({ ...ready, handOff: { ...handOff, yref: 'pu-2' } })).toBe(true);
  });
});

describe('mismatchAction', () => {
  const handOff = signedHandOff();

  it('switches a session older than the click on Yoma', () => {
    expect(mismatchAction(handOff, true)).toBe('switch');
  });

  it('asks for an unsigned, expired or crafted hand-off: a link alone never ends a session', () => {
    expect(mismatchAction({ yref: 'pu-1', ysig: null, yexp: null }, true)).toBe('ask');
    expect(mismatchAction({ ...handOff, ysig: 'forged' }, true)).toBe('ask');
    expect(mismatchAction({ ...handOff, yexp: '9999999999' }, true)).toBe('ask');
    expect(mismatchAction(handOff, true, Number(handOff.yexp))).toBe('ask');
  });

  it("asks on the session the hand-off's own sign-in made: no loop", () => {
    markAutoSignInStarted(handOff);
    expect(mismatchAction(handOff, true)).toBe('ask');
  });

  it('asks after one automatic switch, or when Yoma sign-in is not configured', () => {
    expect(mismatchAction(handOff, false)).toBe('ask');
    markAutoSwitched(handOff);
    expect(mismatchAction(handOff, true)).toBe('ask');
  });

  it('a newer hand-off switches again', () => {
    markAutoSignInStarted(handOff);
    markAutoSwitched(handOff);
    expect(mismatchAction({ ...handOff, yexp: String(Number(handOff.yexp) + 60) }, true)).toBe('switch');
  });
});
