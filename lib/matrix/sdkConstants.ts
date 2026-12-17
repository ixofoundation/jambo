/**
 * Values of matrix-js-sdk enums that shell code needs, without importing the SDK at run time (the
 * SDK stays in the Matrix runtime chunk). Typed as the SDK's own enum members, so call sites keep
 * their types. `lib/matrix/sdkConstants.test.ts` checks every value against the installed SDK, so
 * an SDK upgrade that changes one fails the tests.
 */
import type { ClientEvent, Direction, HttpApiEvent, RoomStateEvent } from 'matrix-js-sdk';

/** `ClientEvent.Sync` */
export const CLIENT_EVENT_SYNC = 'sync' as unknown as ClientEvent.Sync;
/** `ClientEvent.AccountData` */
export const CLIENT_EVENT_ACCOUNT_DATA = 'accountData' as unknown as ClientEvent.AccountData;
/** `EventTimeline.FORWARDS` (`Direction.Forward`) */
export const EVENT_TIMELINE_FORWARDS = 'f' as unknown as Direction.Forward;
/** `RoomStateEvent.Events` */
export const ROOM_STATE_EVENT_EVENTS = 'RoomState.events' as unknown as RoomStateEvent.Events;
/** `HttpApiEvent.SessionLoggedOut` */
export const HTTP_API_EVENT_SESSION_LOGGED_OUT = 'Session.logged_out' as unknown as HttpApiEvent.SessionLoggedOut;
