import { useEffect, useRef } from 'react';
import { useRouter } from 'next/router';

import AuthGuard from '@components/AuthGuard';
import GradientBand from '@components/GradientBand/GradientBand';
import Header from '@components/Header/Header';
import SupportErrorView from '@components/Support/views/SupportErrorView';
import SupportLoadingView from '@components/Support/views/SupportLoadingView';
import { GRADIENT_COLORS } from '@constants/gradientColors';
import { useKycSupportEntityDid } from '@hooks/useKycSupportEntityDid';
import { AnalyticsEvents } from 'lib/analytics/events';
import { track } from 'lib/analytics/client';

/**
 * Where a support notification opens (sw/pushNotice.js). A push only carries
 * the room id, and the support pages need the entity, so this finds JAMBO's
 * support entity (the KYC one) and moves on:
 *   /profile/support?dm=<room id>  →  /profile/support/<entity>/dm/<room id>
 *   /profile/support               →  /profile/support/<entity>
 */
export default function SupportFromPushPage() {
  return (
    <AuthGuard>
      <SupportFromPush />
    </AuthGuard>
  );
}

function SupportFromPush() {
  const router = useRouter();
  const { entityDid, error } = useKycSupportEntityDid();
  const tracked = useRef(false);
  const dm = typeof router.query.dm === 'string' ? router.query.dm : undefined;

  useEffect(() => {
    if (!router.isReady || !entityDid) return;
    if (!tracked.current) {
      tracked.current = true;
      track(AnalyticsEvents.PushOpened);
    }
    const base = `/profile/support/${encodeURIComponent(entityDid)}`;
    void router.replace(dm ? `${base}/dm/${encodeURIComponent(dm)}` : base);
  }, [dm, entityDid, router]);

  return (
    <div style={{ position: 'relative', minHeight: '100vh' }}>
      <GradientBand {...GRADIENT_COLORS.profile} />
      <Header onGradient title='Support' onBack={() => router.push('/profile')} />
      <main
        style={{
          position: 'relative',
          zIndex: 1,
          maxWidth: 'var(--max-width)',
          margin: '0 auto',
          padding: '16px',
          paddingTop: 'calc(var(--header-height) + 20px)',
        }}
      >
        {error ? (
          <SupportErrorView
            message="Couldn't open support. Please try again."
            onClose={() => router.push('/profile')}
          />
        ) : (
          <SupportLoadingView />
        )}
      </main>
    </div>
  );
}
