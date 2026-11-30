import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/router';

import GuestGuard from '@components/GuestGuard';
import { useAuth } from '@hooks/useAuth';
import { LogInIcon } from '@components/Icons/icons';
import { loginViaAuthHub, YOMA_SSO_AVAILABLE, type AuthHubLoginOptions } from 'lib/authHub/redirect';
import { isDevBypass } from 'lib/authHub/devBypass';
import { rememberSignInPage, takeSwitchAccount } from 'lib/authHub/signInFlow';
import { markAutoSignInStarted, peekHandOff, peekYref, shouldAutoSignIn, type YomaHandOff } from '@utils/yomaLink';
import { saveReturnTo } from '@utils/returnTo';

export default function AuthPage() {
  const router = useRouter();
  const { isLoading, isLoggedIn } = useAuth();
  const [isRedirecting, setIsRedirecting] = useState(false);
  // The hand-off this page signs in for by itself (see below); while set, a
  // calm "Signing you in" line stands where the button would be.
  const [autoHandOff, setAutoHandOff] = useState<YomaHandOff | null>(null);
  // Both buttons are disabled while we hand off to the auth hub. If the user
  // comes back with the browser's back button, Chrome and Safari restore this
  // page from the back-forward cache with that state still set, leaving dead
  // buttons. `pageshow` with `persisted` is exactly that restore, so re-enable.
  useEffect(() => {
    // The automatic sign-in is not repeated: the button is the way on.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setIsRedirecting(false);
        setAutoHandOff(null);
      }
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);
  // sessionStorage is browser-only — read after mount to keep SSR happy.
  const [fromYoma, setFromYoma] = useState(false);
  useEffect(() => {
    setFromYoma(peekYref() !== null);
  }, []);
  // Another app on this domain (the youth app under /cleanup) sends people
  // here with a way back. saveReturnTo keeps only internal paths, so a
  // crafted link can never turn this page into a redirect elsewhere.
  useEffect(() => {
    if (!router.isReady) return;
    const back = router.query.returnTo;
    if (typeof back === 'string') saveReturnTo(back);
  }, [router.isReady, router.query.returnTo]);

  // The only sign-in here: through Yoma when configured, else the hub's normal
  // login. IXO team accounts sign in on /ixo (not linked from the app).
  // A sign-in that cannot be secured (no WebCrypto / storage) does not start.
  const [startFailed, setStartFailed] = useState(false);
  function startSignIn(options?: AuthHubLoginOptions) {
    setIsRedirecting(true);
    setStartFailed(false);
    rememberSignInPage('/auth');
    loginViaAuthHub(options).catch(() => {
      setIsRedirecting(false);
      setStartFailed(true);
      setAutoHandOff(null);
    });
  }

  function handleSignIn() {
    startSignIn();
  }

  // Back from "Log out and switch account": the hub and Yoma signed the old
  // account out, now Yoma must ask who is signing in (prompt=login). Read
  // once, so a reload or the back button shows the page instead.
  //
  // Otherwise, arriving from Yoma (a stored hand-off) with Yoma sign-in
  // configured and no sign-in error on the page: sign in by itself, with the
  // default options, so a live Yoma session is reused without a tap (Yoma
  // shows its login page only when there is none). Once per hand-off in this
  // tab (markAutoSignInStarted, recorded before leaving): after an error, a
  // cancelled sign-in, a failed start or the back button the button is
  // shown, never another automatic start. Decided once per page instance
  // (StrictMode runs mount effects twice), started once the session state
  // is known: someone already signed in is sent on by GuestGuard instead.
  const decidedRef = useRef(false);
  useEffect(() => {
    if (decidedRef.current) return;
    decidedRef.current = true;
    const provider = takeSwitchAccount();
    if (provider) {
      startSignIn({ ssoProvider: provider, prompt: 'login' });
      return;
    }
    const handOff = peekHandOff();
    const hasErrorInUrl = new URLSearchParams(window.location.search).has('error');
    if (shouldAutoSignIn({ handOff, yomaSignInAvailable: YOMA_SSO_AVAILABLE, hasError: hasErrorInUrl })) {
      setAutoHandOff(handOff);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (!autoHandOff || isLoading || isLoggedIn || autoStartedRef.current) return;
    autoStartedRef.current = true;
    if (!markAutoSignInStarted(autoHandOff)) {
      // Not recorded, so it could repeat: leave it to the button.
      setAutoHandOff(null);
      return;
    }
    startSignIn();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoHandOff, isLoading, isLoggedIn]);

  function handleDevLogin() {
    router.push('/auth/callback?bypass=true');
  }

  const hasError = !!router.query.error;
  const primaryLabel = isRedirecting
    ? 'Redirecting...'
    : hasError
    ? 'Try Again'
    : YOMA_SSO_AVAILABLE
    ? 'Login with Yoma'
    : 'Sign in';

  return (
    <GuestGuard>
      {/* Viewport-level glow — painting it inside the 400px column leaves a hard seam on desktop. */}
      <div
        aria-hidden
        style={{
          position: 'fixed',
          inset: 0,
          pointerEvents: 'none',
          background: 'radial-gradient(30rem 24rem at 50% 18%, rgba(231, 212, 237, 0.85), transparent 65%)',
        }}
      />
      <div className='screen' style={{ position: 'relative' }}>
        <div className='onboard'>
          <div className='onboard__center'>
            <div className='anim-rise' style={{ textAlign: 'center' }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src='/images/yoma-logo.png'
                alt='Yoma — Impacts Exchange'
                style={{ width: 199, height: 'auto', margin: '0 auto', display: 'block' }}
              />
              <p
                style={{
                  marginTop: 26,
                  fontSize: 17,
                  lineHeight: 1.5,
                  color: 'var(--text-primary)',
                  maxWidth: 260,
                  marginInline: 'auto',
                  textWrap: 'balance',
                }}
              >
                Real tasks. Real pay. A CV that proves it.
              </p>
              {/* A fixed line: the query string is anyone's to craft, so its text is never shown. */}
              {(hasError || startFailed) && (
                <p role='alert' style={{ color: 'var(--error-color)', fontSize: 14, marginTop: 16, lineHeight: 1.5 }}>
                  {startFailed
                    ? "Sign-in couldn't start in this browser. Please try again, or use another browser."
                    : "Sign-in didn't complete. Please try again."}
                </p>
              )}
              {fromYoma && !autoHandOff && (
                <p
                  style={{
                    color: 'var(--text-secondary)',
                    fontSize: 14,
                    marginTop: 16,
                    lineHeight: 1.5,
                    maxWidth: 300,
                    marginInline: 'auto',
                  }}
                >
                  {YOMA_SSO_AVAILABLE ? (
                    <>
                      You&apos;re joining from Yoma — log in with your <strong>Yoma account</strong> so your progress
                      counts towards your Yoma rewards.
                    </>
                  ) : (
                    <>
                      You&apos;re joining from Yoma — please sign in with the <strong>same email</strong> you use on
                      Yoma so your progress counts towards your Yoma rewards.
                    </>
                  )}
                </p>
              )}
            </div>
          </div>
          <div
            className='anim-rise'
            style={{ display: 'flex', flexDirection: 'column', gap: 12, animationDelay: '0.12s' }}
          >
            {autoHandOff ? (
              <p
                role='status'
                aria-live='polite'
                style={{
                  color: 'var(--text-secondary)',
                  fontSize: 15,
                  lineHeight: 1.5,
                  textAlign: 'center',
                  margin: 0,
                }}
              >
                Signing you in with your Yoma account…
              </p>
            ) : (
              <button className='btn btn--primary btn--block' onClick={handleSignIn} disabled={isRedirecting}>
                <LogInIcon size={18} /> {primaryLabel}
              </button>
            )}
            {isDevBypass() && (
              <button className='btn btn--light btn--block' onClick={handleDevLogin}>
                Dev Login (bypass)
              </button>
            )}
          </div>
        </div>
      </div>
    </GuestGuard>
  );
}
