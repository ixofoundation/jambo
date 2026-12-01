/**
 * Push notifications for support DMs (Phase 4, docs/pwa.md).
 *
 * The same setup as Portal Lite: this browser's push subscription is
 * registered with the youth's Matrix homeserver as a pusher. The homeserver
 * checks the account's push rules and sends what passes to Sygnal, which
 * forwards it to the browser's push service and on to sw/sw.js.
 *
 * Push rules belong to the whole ixo account, shared with every ixo app, so
 * JAMBO leaves them alone. The worker sorts what arrives instead: support DMs
 * get a real notification, everything else one silent notice
 * (sw/pushNotice.js).
 */

import { secret } from '@utils/secrets';
import { type PusherSettings, clearPushStore, savePusher, saveSupportSnapshot } from './snapshot';
import {
  type AccountPusher,
  type MatrixSession,
  type PusherRequest,
  listPushers,
  removePusher,
  setPusher,
} from './matrixPush';

/** Must match the app entry in Sygnal's config, or Sygnal rejects the pusher. */
export const PUSH_APP_ID = process.env.NEXT_PUBLIC_PUSH_APP_ID || 'earth.ixo.jambo.web';
/** Shown in other ixo apps' lists of where the account's push goes (Portal Lite's "Pushing to"). */
export const PUSH_APP_NAME = 'JAMBO yoma';
const DEFAULT_GATEWAY = 'https://sygnal.ixo.world/_matrix/push/v1/notify';

export const pushGateway = () => (process.env.NEXT_PUBLIC_PUSH_GATEWAY_URL || DEFAULT_GATEWAY).replace(/\/+$/, '');
export const vapidKey = () => process.env.NEXT_PUBLIC_PUSH_VAPID_KEY || '';

export type PushState = 'unsupported' | 'allow' | 'blocked' | 'on' | 'off';

/**
 * No VAPID key configured means no push: hidden, not broken. iPhone Safari
 * only has PushManager once the app is on the Home Screen, so a Safari tab
 * comes out as unsupported too.
 */
export function pushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window &&
    !!vapidKey() &&
    !!pushGateway()
  );
}

export function sessionFromSecret(): MatrixSession | null {
  const { baseUrl, accessToken, userId } = secret;
  return baseUrl && accessToken && userId ? { baseUrl, accessToken, userId } : null;
}

// ---------------------------------------------------------------------------
// Flags kept on this phone, per account
// ---------------------------------------------------------------------------

/** Where the offer was made. Each is asked once; "Not now" on one doesn't silence the other. */
export type PushAskReason = 'sign_in' | 'dm_invite';

const flagKey = (what: string, userId: string) => `jambo:push:${what}:${userId}`;

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string, on: boolean) {
  try {
    if (on) window.localStorage.setItem(key, '1');
    else window.localStorage.removeItem(key);
  } catch {
    // No storage (private mode): asked again next time.
  }
}

export const wasAsked = (userId: string, reason: PushAskReason) => readFlag(flagKey(`asked-${reason}`, userId));
export const markAsked = (userId: string, reason: PushAskReason) => writeFlag(flagKey(`asked-${reason}`, userId), true);
/** The youth turned push on here, so keepPush puts the pusher back if it goes missing. */
const wantsPush = (userId: string) => readFlag(flagKey('on', userId));
const setWantsPush = (userId: string, on: boolean) => writeFlag(flagKey('on', userId), on);

export function shouldAsk(state: PushState | null, userId: string | null, reason: PushAskReason): boolean {
  if (!userId || wasAsked(userId, reason)) return false;
  return state === 'allow' || state === 'off';
}

// ---------------------------------------------------------------------------
// Subscription
// ---------------------------------------------------------------------------

export function keyBytes(key: string): Uint8Array {
  const base64 = key
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(key.length / 4) * 4, '=');
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function sameKey(held: ArrayBuffer | null | undefined, wanted: Uint8Array): boolean {
  if (!held || held.byteLength !== wanted.byteLength) return false;
  const bytes = new Uint8Array(held);
  return bytes.every((byte, i) => byte === wanted[i]);
}

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
  return navigator.serviceWorker.getRegistration('/');
}

/** This browser's subscription. One made with a different VAPID key (keys rotated) is dropped. */
async function subscriptionOf(create: boolean): Promise<PushSubscription | null> {
  const reg = await registration();
  if (!reg) return null;
  const key = keyBytes(vapidKey());
  let subscription = await reg.pushManager.getSubscription();
  if (subscription && !sameKey(subscription.options.applicationServerKey, key)) {
    await subscription.unsubscribe().catch(() => undefined);
    subscription = null;
  }
  if (!subscription && create) {
    subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  }
  return subscription;
}

export const p256dhOf = (subscription: PushSubscription) => subscription.toJSON().keys?.p256dh;

/** This phone's pushkey, to tell its row apart in the pusher list. */
export async function ownPushkey(): Promise<string | undefined> {
  if (!pushSupported()) return undefined;
  const subscription = await subscriptionOf(false).catch(() => null);
  return subscription ? p256dhOf(subscription) : undefined;
}

export function deviceName(ua: string = navigator.userAgent): string {
  const browser = /edg\//i.test(ua)
    ? 'Edge'
    : /opr\//i.test(ua)
    ? 'Opera'
    : /samsungbrowser/i.test(ua)
    ? 'Samsung Internet'
    : /chrome|crios/i.test(ua)
    ? 'Chrome'
    : /firefox|fxios/i.test(ua)
    ? 'Firefox'
    : /safari/i.test(ua)
    ? 'Safari'
    : 'Browser';
  const platform = /android/i.test(ua)
    ? 'Android'
    : /iphone|ipod/i.test(ua)
    ? 'iPhone'
    : /ipad/i.test(ua)
    ? 'iPad'
    : /mac/i.test(ua)
    ? 'Mac'
    : /windows/i.test(ua)
    ? 'Windows'
    : /linux/i.test(ua)
    ? 'Linux'
    : '';
  return platform ? `${browser} on ${platform}` : browser;
}

/** Sygnal's WebPush shape: the p256dh key is the pushkey; the endpoint and auth secret go in data. */
/** Everything in the pusher but this browser's subscription. sw/sw.js (pusherOf) adds the subscription the same way. */
export function pusherSettings(device: string = deviceName()): PusherSettings {
  return {
    app_id: PUSH_APP_ID,
    app_display_name: PUSH_APP_NAME,
    device_display_name: device,
    kind: 'http',
    lang: 'en',
    append: false,
    data: {
      url: pushGateway(),
      // Only pushes for real events: no "unread count changed" pushes, which
      // would each have to show a notification.
      events_only: true,
    },
  };
}

export function pusherRequest(subscription: PushSubscriptionJSON, device: string = deviceName()): PusherRequest {
  const settings = pusherSettings(device);
  return {
    ...settings,
    pushkey: subscription.keys?.p256dh ?? '',
    data: { ...settings.data, endpoint: subscription.endpoint ?? '', auth: subscription.keys?.auth ?? '' },
  };
}

/** Lets the worker re-register a replaced subscription while yoma is closed. Kept fresh on each app open. */
const saveForWorker = (session: MatrixSession) =>
  savePusher({ baseUrl: session.baseUrl, accessToken: session.accessToken, pusher: pusherSettings() }).catch((err) =>
    console.warn('[push] could not save pusher for the worker', err),
  );

const isOwn = (pusher: AccountPusher, key: string | undefined) =>
  !!key && pusher.app_id === PUSH_APP_ID && pusher.pushkey === key;

// ---------------------------------------------------------------------------
// State and actions
// ---------------------------------------------------------------------------

function permissionState(): PushState | null {
  if (Notification.permission === 'denied') return 'blocked';
  if (Notification.permission === 'default') return 'allow';
  return null;
}

export async function pushState(session: MatrixSession | null): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  // No worker (dev, or the kill switch): nothing could show a push.
  if (!(await registration().catch(() => undefined))) return 'unsupported';
  const byPermission = permissionState();
  if (byPermission) return byPermission;
  const subscription = await subscriptionOf(false).catch(() => null);
  if (!subscription || !session) return 'off';
  const key = p256dhOf(subscription);
  const pushers = await listPushers(session).catch(() => null);
  // Can't reach the homeserver: trust what this phone remembers.
  if (!pushers) return wantsPush(session.userId) ? 'on' : 'off';
  return pushers.some((p) => isOwn(p, key)) ? 'on' : 'off';
}

/** Asks the browser (only ever from a tap), subscribes, and registers the pusher. */
export async function turnPushOn(session: MatrixSession): Promise<PushState> {
  if ((await Notification.requestPermission()) !== 'granted') return permissionState() ?? 'allow';
  const subscription = await subscriptionOf(true);
  if (!subscription) throw new Error('No service worker');
  try {
    await setPusher(session, pusherRequest(subscription.toJSON()));
  } catch (err) {
    await subscription.unsubscribe().catch(() => undefined);
    throw err;
  }
  setWantsPush(session.userId, true);
  await saveForWorker(session);
  return 'on';
}

/** Takes this phone's pusher off the account, unsubscribes, and clears what the worker kept. */
export async function turnPushOff(session: MatrixSession | null): Promise<void> {
  if (session) setWantsPush(session.userId, false);
  await clearPushStore().catch(() => undefined);
  if (!pushSupported()) return;
  const subscription = await subscriptionOf(false).catch(() => null);
  const key = subscription ? p256dhOf(subscription) : undefined;
  if (session && key) await removePusher(session, { app_id: PUSH_APP_ID, pushkey: key });
  await subscription?.unsubscribe().catch(() => undefined);
}

/**
 * On each app open: if push is meant to be on here, put the pusher back when
 * it's missing. Someone may have removed it from another app's list, or the
 * browser replaced the subscription.
 */
export async function keepPush(session: MatrixSession): Promise<boolean> {
  if (!pushSupported() || Notification.permission !== 'granted' || !wantsPush(session.userId)) return false;
  const subscription = await subscriptionOf(true);
  if (!subscription) return false;
  const key = p256dhOf(subscription);
  const pushers = await listPushers(session);
  if (!pushers.some((p) => isOwn(p, key))) await setPusher(session, pusherRequest(subscription.toJSON()));
  await saveForWorker(session);
  return true;
}

export type SupportRooms = {
  supportRoomId: string;
  adminIds: string[];
  dmRoomIds: string[];
};

/** While push is on: give the worker the support room, the admins and the support DMs. */
export async function applySupportRooms(session: MatrixSession, rooms: SupportRooms): Promise<void> {
  // Push was turned off meanwhile: the worker should keep nothing.
  if (!wantsPush(session.userId)) return;
  await saveSupportSnapshot({
    supportRoomIds: [rooms.supportRoomId],
    adminIds: rooms.adminIds,
    dmRoomIds: rooms.dmRoomIds,
  });
}

/** Logout: this phone stops getting pushes for this account, and forgets the offers. */
export async function clearPushOnLogout(session: MatrixSession | null): Promise<void> {
  if (session) {
    writeFlag(flagKey('asked-sign_in', session.userId), false);
    writeFlag(flagKey('asked-dm_invite', session.userId), false);
  }
  await turnPushOff(session);
}

export { listPushers, removePusher };
export type { AccountPusher, MatrixSession };
