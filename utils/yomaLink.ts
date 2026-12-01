/**
 * Client-side state for the DID ↔ Yoma account link flow.
 *
 * - The hand-off — `yref`, with the worker's signature `ysig` and expiry
 *   `yexp` when it sends them — that the yoma worker appends to its redirect
 *   (`/entities/<did>?yref=<partnerUserId>&ysig=…&yexp=…`). `yref` names WHICH
 *   Yoma user this hand-off was for; after login we compare it against the
 *   logged-in account's own `yomaId` to detect a wrong-account sign-in, and
 *   the bind forwards all three so the worker can settle an ambiguous match
 *   (it honours only a yref whose signature verifies). The three are one
 *   record: captured together, only from the worker's redirect into the
 *   entity page (yomaLinkHandOffRoute), replaced together by a newer
 *   hand-off, cleared together, and never changed. Kept in sessionStorage so
 *   it survives the same-tab auth-hub round trip.
 * - Link cache — the last `{ email, yomaId }` the worker reported, keyed by
 *   DID, so the root check doesn't re-query on every page. A completed link
 *   (`yomaId` set) is permanent server-side; an incomplete one is re-checked
 *   once per browser session (the Yoma match can complete server-side later).
 * - Two markers per hand-off, in sessionStorage next to it: the sign-in page
 *   offered the Yoma sign-in for it (the "Welcome from Yoma" dialog, or the
 *   sign-in that continues by itself after an automatic switch), and the
 *   link check switched an older account out by itself. Each happens at most
 *   once per hand-off, which is what keeps the dialog from coming back and
 *   both automatic steps from ever looping. Cleared with the hand-off
 *   (clearYref); a newer hand-off starts fresh.
 *
 * Everything here is cleared on logout — a public PC must not leak the
 * previous user's link state (or resume their hand-off) to the next login.
 */

const YREF_KEY = 'ixo_yoma_yref';
const LINK_CACHE_KEY = 'ixo_yoma_link';
const CHECKED_KEY = 'ixo_yoma_checked';
const HANDOFF_BOUND_KEY = 'ixo_yoma_handoff_bound';
const AUTO_SIGN_IN_KEY = 'ixo_yoma_auto_sign_in';
const AUTO_SWITCH_KEY = 'ixo_yoma_auto_switch';
// A hand-off marker older than a day is stale — drop rather than confuse.
const YREF_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The Next route the yoma worker redirects into: the only place a hand-off is taken from. */
export const YOMA_HANDOFF_ROUTE = '/entities/[entityId]';

/** The hand-off query parameters, stripped from the address bar wherever they appear. */
export const YOMA_HANDOFF_PARAMS = ['yref', 'ysig', 'yexp'] as const;

export interface YomaLinkState {
  email: string | null;
  yomaId: string | null;
}

/** One hand-off, exactly as the worker sent it. `ysig`/`yexp` are null for an older, unsigned link. */
export interface YomaHandOff {
  yref: string;
  ysig: string | null;
  yexp: string | null;
}

type QueryValue = string | string[] | null | undefined;

/** A single, non-empty query value; a repeated or missing parameter is no value. */
function single(value: QueryValue): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The hand-off in a redirect's query (URLSearchParams `get` values or a Next
 * `router.query`), or null without a `yref`. A `ysig`/`yexp` without `yref`
 * is ignored. Values are taken as they are, never trimmed or rebuilt.
 */
export function handOffFromQuery(query: {
  yref?: QueryValue;
  ysig?: QueryValue;
  yexp?: QueryValue;
}): YomaHandOff | null {
  const yref = single(query.yref);
  if (!yref) return null;
  return { yref, ysig: single(query.ysig), yexp: single(query.yexp) };
}

/**
 * Reads the hand-off parameters of a page address: the hand-off itself only
 * on the worker's entry route (YOMA_HANDOFF_ROUTE), the address with all
 * three removed on any route. `cleaned` is null when there was nothing to
 * remove. A repeated parameter counts as absent.
 */
export function takeHandOffFromUrl(
  href: string,
  routePathname: string,
): { handOff: YomaHandOff | null; cleaned: string | null } {
  const url = new URL(href);
  if (!YOMA_HANDOFF_PARAMS.some((name) => url.searchParams.has(name))) return { handOff: null, cleaned: null };
  const one = (name: string) => {
    const values = url.searchParams.getAll(name);
    return values.length === 1 ? values[0] : null;
  };
  const handOff =
    routePathname === YOMA_HANDOFF_ROUTE
      ? handOffFromQuery({ yref: one('yref'), ysig: one('ysig'), yexp: one('yexp') })
      : null;
  for (const name of YOMA_HANDOFF_PARAMS) url.searchParams.delete(name);
  return { handOff, cleaned: url.pathname + url.search + url.hash };
}

/** Stores a hand-off, replacing any earlier one whole (never a mix of two). */
export function saveHandOff(handOff: YomaHandOff): void {
  if (!handOff.yref) return;
  try {
    sessionStorage.setItem(
      YREF_KEY,
      JSON.stringify({ yref: handOff.yref, ysig: handOff.ysig, yexp: handOff.yexp, ts: Date.now() }),
    );
  } catch {
    // Storage unavailable — losing the marker only skips the mismatch check.
  }
}

/** Reads without clearing — the hand-off stays until matched, dismissed, or logout. */
export function peekHandOff(): YomaHandOff | null {
  try {
    const raw = sessionStorage.getItem(YREF_KEY);
    if (!raw) return null;
    const { yref, ysig, yexp, ts } = JSON.parse(raw) as {
      yref?: unknown;
      ysig?: unknown;
      yexp?: unknown;
      ts?: unknown;
    };
    if (typeof yref !== 'string' || !yref) return null;
    if (typeof ts !== 'number' || Date.now() - ts > YREF_MAX_AGE_MS) {
      sessionStorage.removeItem(YREF_KEY);
      return null;
    }
    return {
      yref,
      ysig: typeof ysig === 'string' && ysig ? ysig : null,
      yexp: typeof yexp === 'string' && yexp ? yexp : null,
    };
  } catch {
    return null;
  }
}

/** The stored hand-off's `yref` only (the sign-in pages' "joining from Yoma" line). */
export function peekYref(): string | null {
  return peekHandOff()?.yref ?? null;
}

/**
 * Clears the whole hand-off: yref, ysig and yexp together, and the
 * automatic sign-in / account-switch markers kept for it.
 */
export function clearYref(): void {
  try {
    sessionStorage.removeItem(YREF_KEY);
    sessionStorage.removeItem(AUTO_SIGN_IN_KEY);
    sessionStorage.removeItem(AUTO_SWITCH_KEY);
  } catch {
    // Storage unavailable — nothing to clear.
  }
}

function handOffKey(did: string, handOff: YomaHandOff): string {
  return JSON.stringify([did, handOff.yref, handOff.ysig, handOff.yexp]);
}

/** One hand-off, as a stable string: a newer hand-off (any of the three changed) is a different one. */
function handOffId(handOff: YomaHandOff): string {
  return JSON.stringify([handOff.yref, handOff.ysig, handOff.yexp]);
}

/** Stores the marker and reads it back: true only when it is really there (so a guard built on it holds). */
function markForHandOff(key: string, handOff: YomaHandOff): boolean {
  try {
    sessionStorage.setItem(key, handOffId(handOff));
    return sessionStorage.getItem(key) === handOffId(handOff);
  } catch {
    return false;
  }
}

function isMarkedForHandOff(key: string, handOff: YomaHandOff): boolean {
  try {
    return sessionStorage.getItem(key) === handOffId(handOff);
  } catch {
    return false;
  }
}

/**
 * The sign-in page offered the Yoma sign-in for this hand-off, in this tab:
 * it showed the "Welcome from Yoma" dialog, or (after an automatic switch)
 * started the sign-in by itself. Recorded BEFORE the dialog shows or the page
 * leaves for the hub, so it happens once per hand-off: after "Not now", an
 * error, a cancelled sign-in, a failed start or the back button the page
 * shows its own button instead. False when it could not be stored; the
 * caller then offers nothing, so it can never repeat or loop.
 *
 * Any sign-in after this is the hand-off's own (see mismatchAction).
 */
export function markSignInOffered(handOff: YomaHandOff): boolean {
  return markForHandOff(AUTO_SIGN_IN_KEY, handOff);
}

/** Whether the sign-in page already offered the Yoma sign-in for this hand-off in this tab. */
export function wasSignInOffered(handOff: YomaHandOff): boolean {
  return isMarkedForHandOff(AUTO_SIGN_IN_KEY, handOff);
}

/**
 * The link check signed an older, different account out by itself for this
 * hand-off (so the right Yoma account could sign in). Recorded before the
 * sign-out, at most once per hand-off; false when it could not be stored, and
 * the caller then shows the "Not the right account" choice instead.
 */
export function markAutoSwitched(handOff: YomaHandOff): boolean {
  return markForHandOff(AUTO_SWITCH_KEY, handOff);
}

/** Whether the link check already switched accounts by itself for this hand-off in this tab. */
export function wasAutoSwitched(handOff: YomaHandOff): boolean {
  return isMarkedForHandOff(AUTO_SWITCH_KEY, handOff);
}

// The worker signs a hand-off for 24 hours (its HANDOFF_MARKER_TTL_SECONDS),
// with a base64url HMAC-SHA256 (32 bytes = 43 characters, no padding).
const HANDOFF_SIGNED_TTL_SECONDS = 24 * 60 * 60;
const CLOCK_SKEW_SECONDS = 5 * 60;
const YSIG_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const YEXP_FORMAT = /^\d{1,12}$/;

/**
 * Whether the hand-off is shaped like one the worker signed and has not
 * expired: a `ysig` of the worker's signature format and a `yexp` in the
 * future but no further than the worker's 24 hours (plus clock skew). This
 * is only the cheap first gate before an automatic account switch: the
 * signature key is the worker's secret, so a crafted link can still pass it.
 * The switch also needs the worker to confirm the hand-off
 * (lib/yomaSync/client verifyHandOff); an unsigned, expired or malformed one
 * is never sent there and only ever gets the choices a person makes.
 */
export function isSignedHandOff(handOff: YomaHandOff, nowSeconds: number = Math.floor(Date.now() / 1000)): boolean {
  const { ysig, yexp } = handOff;
  if (!ysig || !yexp || !YSIG_FORMAT.test(ysig) || !YEXP_FORMAT.test(yexp)) return false;
  const expires = Number(yexp);
  return expires > nowSeconds && expires <= nowSeconds + HANDOFF_SIGNED_TTL_SECONDS + CLOCK_SKEW_SECONDS;
}

/**
 * What the sign-in page (/auth) does for a waiting hand-off, while nobody is
 * signed in (a "switch account" return is handled before this and always
 * wins):
 *  - 'continue': the link check just switched an older account out for this
 *    hand-off (wasAutoSwitched, after the worker confirmed it) and it is
 *    still unexpired: start the Yoma sign-in by itself. The person saw
 *    "Switching to your Yoma account…", so it is explained.
 *  - 'welcome': any other hand-off, signed or not (nothing happens without
 *    the person's click): show the "Welcome from Yoma" dialog.
 *  - 'none': no hand-off, Yoma sign-in not configured, a sign-in error on
 *    the page, or the sign-in was already offered for this hand-off in this
 *    tab (wasSignInOffered): the page with its own button.
 */
export function signInPageAction(options: {
  handOff: YomaHandOff | null;
  yomaSignInAvailable: boolean;
  hasError: boolean;
  nowSeconds?: number;
}): 'continue' | 'welcome' | 'none' {
  const { handOff, yomaSignInAvailable, hasError, nowSeconds } = options;
  if (!handOff || !yomaSignInAvailable || hasError || wasSignInOffered(handOff)) return 'none';
  return wasAutoSwitched(handOff) && isSignedHandOff(handOff, nowSeconds) ? 'continue' : 'welcome';
}

/**
 * What the link check does when the signed-in account is not the one the
 * hand-off was for:
 *  - 'verify': a signed-looking, unexpired hand-off (isSignedHandOff) on a
 *    session older than the click on Yoma (the sign-in page has not offered
 *    a sign-in for this hand-off, and it has not switched before). Ask the
 *    worker whether the hand-off is genuine (verifyHandOff); only on its yes
 *    sign this account out here and let the sign-in page sign the Yoma
 *    account in by itself, since the Yoma session in this browser is the
 *    person who just clicked. Any other answer: the choice, as for 'ask'.
 *  - 'ask': the hand-off is not signed or has expired (a crafted link must
 *    never end someone's session without their click), the session came
 *    from this hand-off's own sign-in, it already switched once, or Yoma
 *    sign-in is not configured. Show the "Not the right account" choice.
 */
export function mismatchAction(
  handOff: YomaHandOff,
  yomaSignInAvailable: boolean,
  nowSeconds?: number,
): 'verify' | 'ask' {
  if (!yomaSignInAvailable || !isSignedHandOff(handOff, nowSeconds)) return 'ask';
  if (wasSignInOffered(handOff) || wasAutoSwitched(handOff)) return 'ask';
  return 'verify';
}

/**
 * Whether this exact hand-off was already sent with a bind for this DID in
 * this tab. A bind the worker answered with `yomaId: null` (an unsigned,
 * expired or non-matching marker) is not sent again on every page load.
 */
export function wasHandOffBound(did: string, handOff: YomaHandOff): boolean {
  try {
    return sessionStorage.getItem(HANDOFF_BOUND_KEY) === handOffKey(did, handOff);
  } catch {
    return false;
  }
}

/**
 * Whether the link check calls bind (it costs auth-hub reads), given the
 * worker's status answer:
 *  - the DID never bound (no verified contact yet);
 *  - a signed hand-off this tab has not sent yet, for a DID still unmatched;
 *  - once per browser session, a DID bound by phone alone and not linked (a
 *    phone-only Yoma account, which Yoma never hands off): the worker reports
 *    its completions to Yoma by that phone and re-reads it from the hub on
 *    every bind, so the number stays the one Yoma verified most recently.
 */
export function shouldBind(
  status: { email: string | null; yomaId: string | null; contact?: 'email' | 'phone' | null },
  options: { handOff: YomaHandOff | null; handOffSent: boolean; checkedThisSession: boolean },
): boolean {
  if (status.contact === 'phone' && !status.yomaId && !options.checkedThisSession) return true;
  const bound = !!status.email || !!status.contact;
  return !options.handOffSent && (!bound || (!!options.handOff && !status.yomaId));
}

export function markHandOffBound(did: string, handOff: YomaHandOff): void {
  try {
    sessionStorage.setItem(HANDOFF_BOUND_KEY, handOffKey(did, handOff));
  } catch {
    // Storage unavailable — worst case one more bind on the next page load.
  }
}

export function getCachedLink(did: string): YomaLinkState | null {
  try {
    const raw = localStorage.getItem(LINK_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { did?: unknown; email?: unknown; yomaId?: unknown };
    if (parsed.did !== did) return null; // another account's cache — ignore
    return {
      email: typeof parsed.email === 'string' ? parsed.email : null,
      yomaId: typeof parsed.yomaId === 'string' ? parsed.yomaId : null,
    };
  } catch {
    return null;
  }
}

export function setCachedLink(did: string, link: YomaLinkState): void {
  try {
    localStorage.setItem(LINK_CACHE_KEY, JSON.stringify({ did, ...link, ts: Date.now() }));
  } catch {
    // Storage unavailable — the check just re-runs next session.
  }
}

/** Once-per-browser-session guard for the root status/bind check. */
export function wasCheckedThisSession(did: string): boolean {
  try {
    return sessionStorage.getItem(CHECKED_KEY) === did;
  } catch {
    return false;
  }
}

export function markCheckedThisSession(did: string): void {
  try {
    sessionStorage.setItem(CHECKED_KEY, did);
  } catch {
    // Storage unavailable — worst case the check repeats (it's cheap).
  }
}

/**
 * Clears the link cache + session-check flag. Called on EVERY logout. The
 * yref is cleared separately — a "switch account" logout keeps it so the
 * hand-off comparison re-runs for the next sign-in.
 */
export function clearLinkState(): void {
  try {
    localStorage.removeItem(LINK_CACHE_KEY);
    sessionStorage.removeItem(CHECKED_KEY);
    sessionStorage.removeItem(HANDOFF_BOUND_KEY);
  } catch {
    // Storage unavailable — nothing to clear.
  }
}
