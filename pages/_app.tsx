import type { AppProps } from 'next/app';

import '@styles/fonts.css';
import '@styles/globals.scss';
import '@styles/variables.scss';
import 'react-toastify/dist/ReactToastify.css';
// maplibre's stylesheet (70 kB) loads with the map (lib/here/HereMap.tsx),
// not on every page. Only the map's own small global rules stay here: Next 12
// accepts a project's global CSS from this file only.
import '../lib/here/here-map.css';
import { ReduxProvider } from '@store/provider';
import { ThemeProvider } from '@providers/theme';
import { AuthProvider } from '@providers/auth';
import { BackgroundSetupProvider } from '@providers/backgroundSetup';
import { YomaLinkProvider } from '@providers/yomaLink';
import { ToastContainer } from '@components/Toast/Toast';
import ChunkErrorNotice from '@components/Toast/ChunkErrorNotice';
import EmailNotificationPrompt from '@components/EmailNotifier/EmailNotificationPrompt';
import Dock from '@components/Dock/Dock';
import AnalyticsConsentBanner from '@components/Analytics/AnalyticsConsentBanner';
import AnalyticsIdentitySync from '@components/Analytics/AnalyticsIdentitySync';
import { initAnalytics } from 'lib/analytics/client';
import { captureLandingCampaign } from 'lib/analytics/campaign';
import { installChunkRecovery } from 'lib/chunkRecovery';

// Before anything can redirect: the auth guard replaces a logged-out visit
// with /auth, dropping the partner link's utm_* tags. Local only — nothing is
// sent unless the user accepts the consent banner. See lib/analytics/campaign.
captureLandingCampaign();
// No-op on the server, off-mainnet, and until the user has accepted the
// consent banner (accepting calls initAnalytics() again). See lib/analytics.
initAnalytics();
// Code that loads on demand: retry a failed download once, then reload once
// per build when that is safe, else show ChunkErrorNotice. See lib/chunkRecovery.
installChunkRecovery();

function MyApp({ Component, pageProps }: AppProps) {
  return (
    <ReduxProvider>
      <ThemeProvider>
        <AuthProvider>
          <BackgroundSetupProvider>
            <YomaLinkProvider>
              <AnalyticsIdentitySync />
              <Component {...pageProps} />
              <Dock />
              <EmailNotificationPrompt />
              <AnalyticsConsentBanner />
              <ToastContainer />
              <ChunkErrorNotice />
            </YomaLinkProvider>
          </BackgroundSetupProvider>
        </AuthProvider>
      </ThemeProvider>
    </ReduxProvider>
  );
}

export default MyApp;
