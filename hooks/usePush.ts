import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '@hooks/useAuth';
import { AnalyticsEvents, type PushSource } from 'lib/analytics/events';
import { track } from 'lib/analytics/client';
import { supportRoomsChanged } from 'lib/pwa/push/events';
import {
  type AccountPusher,
  PUSH_APP_ID,
  type PushState,
  listPushers,
  ownPushkey,
  pushState,
  pushSupported,
  removePusher,
  sessionFromSecret,
  turnPushOff,
  turnPushOn,
} from 'lib/pwa/push/push';

/** Push state and actions for the ask sheet and the Settings row. `state` is null until known. */
export function usePush() {
  const { isLoggedIn } = useAuth();
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pushers, setPushers] = useState<AccountPusher[]>([]);
  const [ownKey, setOwnKey] = useState<string>();
  const [removing, setRemoving] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const session = sessionFromSecret();
    if (!pushSupported()) {
      setState('unsupported');
      return;
    }
    const [next, list, key] = await Promise.all([
      pushState(session),
      session ? listPushers(session).catch(() => [] as AccountPusher[]) : Promise.resolve([]),
      ownPushkey(),
    ]);
    setState(next);
    setPushers(list);
    setOwnKey(key);
  }, []);

  useEffect(() => {
    if (isLoggedIn) void refresh();
  }, [isLoggedIn, refresh]);

  const turnOn = useCallback(
    async (source: PushSource): Promise<PushState | null> => {
      const session = sessionFromSecret();
      if (!session) return null;
      setBusy(true);
      setFailed(false);
      try {
        const next = await turnPushOn(session);
        setState(next);
        if (next === 'on') {
          track(AnalyticsEvents.PushEnabled, { source });
          // Mute the shared support room and give the worker the DM list.
          supportRoomsChanged();
        } else if (next === 'blocked') {
          track(AnalyticsEvents.PushBlocked, { source });
        }
        await refresh();
        return next;
      } catch (err) {
        console.warn('[push] turn on failed', err);
        setFailed(true);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  const turnOff = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    try {
      await turnPushOff(sessionFromSecret());
      track(AnalyticsEvents.PushDisabled);
      await refresh();
    } catch (err) {
      console.warn('[push] turn off failed', err);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  const remove = useCallback(
    async (pusher: AccountPusher) => {
      const session = sessionFromSecret();
      if (!session) return;
      setRemoving(pusher.pushkey);
      setFailed(false);
      try {
        await removePusher(session, pusher);
        track(AnalyticsEvents.PushPusherRemoved, { own_app: pusher.app_id === PUSH_APP_ID });
        await refresh();
      } catch (err) {
        console.warn('[push] remove pusher failed', err);
        setFailed(true);
      } finally {
        setRemoving(null);
      }
    },
    [refresh],
  );

  return { state, busy, failed, pushers, ownKey, removing, turnOn, turnOff, remove, refresh };
}
