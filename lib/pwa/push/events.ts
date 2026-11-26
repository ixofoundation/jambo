/**
 * Small signals between the support screens and the push UI
 * (components/Pwa/Push.tsx), so the support code doesn't import the push UI.
 */

import type { PushAskReason } from './push';

let askReason: PushAskReason | null = null;
const askListeners = new Set<() => void>();
const supportListeners = new Set<() => void>();

/** Offer push now. The sheet still checks it can work and hasn't been asked for this reason before. */
export function requestPushAsk(reason: PushAskReason) {
  askReason = reason;
  askListeners.forEach((fn) => fn());
}

export function closePushAsk() {
  askReason = null;
  askListeners.forEach((fn) => fn());
}

export const getPushAskReason = () => askReason;

export function subscribePushAsk(fn: () => void): () => void {
  askListeners.add(fn);
  return () => askListeners.delete(fn);
}

/** A support DM was accepted or opened: the worker's list of support DMs needs a refresh. */
export function supportRoomsChanged() {
  supportListeners.forEach((fn) => fn());
}

export function subscribeSupportRooms(fn: () => void): () => void {
  supportListeners.add(fn);
  return () => supportListeners.delete(fn);
}
