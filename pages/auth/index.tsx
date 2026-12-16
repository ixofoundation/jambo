import { useEffect, useState } from 'react';
import { useRouter } from 'next/router';

import GuestGuard from '@components/GuestGuard';
import { LogInIcon } from '@components/Icons/icons';
import { loginViaAuthHub, YOMA_SSO_AVAILABLE, type AuthHubLoginOptions } from 'lib/authHub/redirect';
// The flag only: the bypass session code (cosmjs) is never part of this page.
import { DEV_BYPASS } from 'lib/authHub/config';
import { rememberSignInPage, takeSwitchAccount } from 'lib/authHub/signInFlow';
import { peekYref } from '@utils/yomaLink';
import { saveReturnTo } from '@utils/returnTo';

export default function AuthPage() {
  const router = useRouter();
  const [isRedirecting, setIsRedirecting] = useState(false);
  // Both buttons are disabled while we hand off to the auth hub. If the user
  // comes back with the browser's back button, Chrome and Safari restore this
  // page from the back-forward cache with that state still set, leaving dead
  // buttons. `pageshow` with `persisted` is exactly that restore, so re-enable.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setIsRedirecting(false);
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

  // The main sign-in here: through Yoma when configured, else the hub's normal
  // login. With Yoma configured, a quiet "Sign in with IXO" button under it
  // starts the hub's normal login too (handleIxoSignIn), for people who
  // signed up with IXO before; IXO team accounts also have /ixo.
  // A sign-in that cannot be secured (no WebCrypto / storage) does not start.
  const [startFailed, setStartFailed] = useState(false);
  function startSignIn(options?: AuthHubLoginOptions) {
    setIsRedirecting(true);
    setStartFailed(false);
    rememberSignInPage('/auth');
    loginViaAuthHub(options).catch(() => {
      setIsRedirecting(false);
      setStartFailed(true);
    });
  }

  function handleSignIn() {
    startSignIn();
  }

  // The hub's normal IXO login, exactly as /ixo starts it, but "Try again"
  // comes back here (rememberSignInPage('/auth') in startSignIn), where both
  // choices are. A waiting Yoma hand-off stays, so the deep link still opens
  // after sign-in and the link check still compares the account.
  function handleIxoSignIn() {
    startSignIn({ viaYoma: false });
  }

  // Back from "Log out and switch account": the hub and Yoma signed the old
  // account out, now Yoma must ask who is signing in (prompt=login). Read
  // once, so a reload or the back button shows the page instead.
  useEffect(() => {
    const provider = takeSwitchAccount();
    if (provider) startSignIn({ ssoProvider: provider, prompt: 'login' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
              {fromYoma && (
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
            <button className='btn btn--primary btn--block' onClick={handleSignIn} disabled={isRedirecting}>
              <LogInIcon size={18} /> {primaryLabel}
            </button>
            {/* Without Yoma configured the main button already is the IXO sign-in. */}
            {YOMA_SSO_AVAILABLE && (
              <button
                type='button'
                className='btn btn--text'
                onClick={handleIxoSignIn}
                disabled={isRedirecting}
                style={{ alignSelf: 'center', minHeight: 44, fontSize: 14, fontWeight: 500 }}
              >
                Sign in with IXO
              </button>
            )}
            {DEV_BYPASS && (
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
