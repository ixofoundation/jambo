import { useEffect, useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/router';

import { BellIcon } from '@components/Icons/icons';
import { useAuth } from '@hooks/useAuth';
import { useBackgroundSetup } from '@hooks/useBackgroundSetup';
import { useKycSupportEntityDid } from '@hooks/useKycSupportEntityDid';
import { usePush } from '@hooks/usePush';
import { AnalyticsEvents } from 'lib/analytics/events';
import { track } from 'lib/analytics/client';
import { getInstallState, getServerInstallState, subscribeInstall } from 'lib/pwa/install';
import {
  closePushAsk,
  getPushAskReason,
  requestPushAsk,
  subscribePushAsk,
  subscribeSupportRooms,
} from 'lib/pwa/push/events';
import {
  type PushAskReason,
  applySupportRooms,
  keepPush,
  markAsked,
  sessionFromSecret,
  shouldAsk,
} from 'lib/pwa/push/push';
import {
  buildSupportRoomAlias,
  fetchSupportAdminUserIds,
  findJoinedDmsWithAdmins,
  resolveSupportRoom,
} from 'lib/matrix/support';
import Pushers from './Pushers';
import styles from './Pwa.module.scss';

/**
 * Signed in: keeps this phone's pusher registered, keeps the support room
 * muted and the worker's DM list fresh, routes notification taps, and clears
 * the app badge when the app is looked at. See docs/pwa.md (Phase 4).
 */
export function PushKeeper() {
  const router = useRouter();
  const { isLoggedIn } = useAuth();
  const [active, setActive] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!isLoggedIn) {
      setActive(false);
      return;
    }
    let live = true;
    const keep = () => {
      const session = sessionFromSecret();
      if (!session) return;
      void keepPush(session)
        .then((on) => {
          if (live && on) {
            setActive(true);
            setTick((t) => t + 1);
          }
        })
        .catch((err) => console.warn('[push] keep failed', err));
    };
    keep();
    const unsubscribe = subscribeSupportRooms(() => {
      setActive(true);
      setTick((t) => t + 1);
    });

    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'PUSH_SUBSCRIPTION_CHANGED') keep();
      if (event.data?.type === 'PUSH_OPEN' && typeof event.data.href === 'string') {
        const url = new URL(event.data.href, window.location.origin);
        if (url.origin === window.location.origin) void router.push(url.pathname + url.search);
      }
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => {
      live = false;
      unsubscribe();
      navigator.serviceWorker?.removeEventListener('message', onMessage);
    };
  }, [isLoggedIn, router]);

  useEffect(() => {
    // The Badging API: Android Chrome and installed iPhone apps. Not in this TypeScript's DOM types.
    const badging = navigator as Navigator & { clearAppBadge?: () => Promise<void> };
    const clear = () => {
      if (document.visibilityState === 'visible') void badging.clearAppBadge?.().catch(() => undefined);
    };
    clear();
    document.addEventListener('visibilitychange', clear);
    return () => document.removeEventListener('visibilitychange', clear);
  }, []);

  return active && isLoggedIn ? <SupportSync tick={tick} /> : null;
}

/** Only mounted while push is on, so phones without push never load the KYC form for this. */
function SupportSync({ tick }: { tick: number }) {
  const { entityDid } = useKycSupportEntityDid();
  const { awaitCompletion, getMatrixClient } = useBackgroundSetup();

  useEffect(() => {
    if (!entityDid) return;
    let live = true;
    (async () => {
      await awaitCompletion({ quiet: true });
      const mx = getMatrixClient();
      const session = sessionFromSecret();
      const domain = mx?.getDomain();
      if (!live || !mx || !session || !domain) return;
      const { roomId } = await resolveSupportRoom(mx, buildSupportRoomAlias(entityDid, domain));
      // Not joined yet, or the room hides its state: mute anyway, the DM list fills in later.
      const admins = await fetchSupportAdminUserIds(mx, roomId).catch(() => new Set<string>());
      const dms = findJoinedDmsWithAdmins(mx, admins);
      if (!live) return;
      await applySupportRooms(session, {
        supportRoomId: roomId,
        adminIds: [...admins],
        dmRoomIds: dms.map((d) => d.roomId),
      });
    })().catch((err) => console.warn('[push] support sync failed', err));
    return () => {
      live = false;
    };
  }, [awaitCompletion, entityDid, getMatrixClient, tick]);

  return null;
}

// Pages where nothing may pop up: sign-in steps and the claim form (same as components/Pwa/Pwa.tsx).
const QUIET_ROUTES = ['/auth', '/entities/[entityId]/claimCollections/[collectionId]/[formType]'];
// After sign-in, give the app a moment to settle before offering.
const SIGN_IN_ASK_DELAY_MS = 4000;

/**
 * "Get support messages on your phone": offered once after sign-in, and once
 * when the youth accepts a support DM invite. "Not now" on one doesn't stop
 * the other. The browser's own prompt only shows after "Turn on".
 */
export function PushAsk() {
  const { pathname } = useRouter();
  const { isLoggedIn } = useAuth();
  const { state, busy, failed, pushers, ownKey, removing, turnOn, remove, refresh } = usePush();
  const reason = useSyncExternalStore(subscribePushAsk, getPushAskReason, () => null);
  // Settings may have changed push since this mounted.
  useEffect(() => {
    if (reason) void refresh();
  }, [reason, refresh]);
  const install = useSyncExternalStore(subscribeInstall, getInstallState, getServerInstallState);
  const [listing, setListing] = useState(false);
  const userId = sessionFromSecret()?.userId ?? null;
  const quiet = QUIET_ROUTES.some((r) => pathname === r || pathname.startsWith(`${r}/`));
  const installOpen = !!install.platform && !!install.openTrigger;

  // The sign-in offer, once push could work here. If another dialog is up
  // then (the email offer, say), wait for the next app open: one ask per visit.
  useEffect(() => {
    if (!isLoggedIn || !userId || reason || !shouldAsk(state, userId, 'sign_in')) return;
    const timer = setTimeout(() => {
      if (!document.querySelector('[aria-modal="true"]')) requestPushAsk('sign_in');
    }, SIGN_IN_ASK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isLoggedIn, reason, state, userId]);

  const open = !!reason && !!userId && isLoggedIn && !quiet && !installOpen && shouldAsk(state, userId, reason);

  useEffect(() => {
    if (open && reason) track(AnalyticsEvents.PushPromptShown, { source: reason });
  }, [open, reason]);

  // Asked for a reason that can't be offered (already on, blocked, asked before): drop it.
  useEffect(() => {
    if (reason && state !== null && userId && !shouldAsk(state, userId, reason)) closePushAsk();
  }, [reason, state, userId]);

  if (!open || !reason || !userId) return null;

  const finish = (asked: PushAskReason) => {
    markAsked(userId, asked);
    setListing(false);
    closePushAsk();
  };
  const notNow = () => {
    track(AnalyticsEvents.PushDeclined, { source: reason });
    finish(reason);
  };
  const others = pushers.filter((p) => p.pushkey !== ownKey);

  return (
    <>
      <button className='sheet-scrim anim-fade' aria-label='Close' onClick={notNow} />
      <div className='sheet sheet--in' role='dialog' aria-modal='true' aria-labelledby='push-ask-title'>
        <div className='sheet__grip' />
        <div className={styles.head}>
          <span className={styles.pushIcon}>
            <BellIcon size={28} />
          </span>
          <div>
            <h3 id='push-ask-title'>Get support messages on your phone</h3>
            <p className={styles.lead}>
              {reason === 'dm_invite' ? 'Support wants to chat with you. ' : ''}
              We&apos;ll let you know when support messages you, even when yoma is closed.
            </p>
          </div>
        </div>

        {others.length > 0 && (
          <div className={styles.pushersBlock}>
            <button
              type='button'
              className={styles.pushersToggle}
              aria-expanded={listing}
              onClick={() => setListing((v) => !v)}
            >
              Your account already sends notifications to {others.length} other{' '}
              {others.length === 1 ? 'place' : 'places'}
            </button>
            {listing && <Pushers pushers={pushers} ownKey={ownKey} removing={removing} onRemove={remove} />}
          </div>
        )}

        {failed && (
          <p role='alert' className={styles.pushError}>
            Couldn&apos;t turn on notifications. Check your connection and try again.
          </p>
        )}

        <div className={styles.actions}>
          <button
            type='button'
            className='btn btn--primary btn--block'
            disabled={busy}
            onClick={() =>
              void turnOn(reason).then((next) => {
                if (next) finish(reason);
              })
            }
          >
            {busy ? 'Turning on…' : 'Turn on'}
          </button>
          <button type='button' className={styles.later} disabled={busy} onClick={notNow}>
            Not now
          </button>
        </div>
      </div>
    </>
  );
}
