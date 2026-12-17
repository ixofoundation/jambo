import { describe, expect, it } from 'vitest';
import { ClientEvent, Direction, EventTimeline, HttpApiEvent, RoomStateEvent } from 'matrix-js-sdk';

import {
  CLIENT_EVENT_ACCOUNT_DATA,
  CLIENT_EVENT_SYNC,
  EVENT_TIMELINE_FORWARDS,
  HTTP_API_EVENT_SESSION_LOGGED_OUT,
  ROOM_STATE_EVENT_EVENTS,
} from './sdkConstants';

// The shell uses these strings instead of importing the SDK; they must equal the installed SDK.
describe('Matrix SDK constants used without the SDK', () => {
  it('equal the installed SDK values', () => {
    expect(CLIENT_EVENT_SYNC).toBe(ClientEvent.Sync);
    expect(CLIENT_EVENT_ACCOUNT_DATA).toBe(ClientEvent.AccountData);
    expect(EVENT_TIMELINE_FORWARDS).toBe(EventTimeline.FORWARDS);
    expect(EVENT_TIMELINE_FORWARDS).toBe(Direction.Forward);
    expect(ROOM_STATE_EVENT_EVENTS).toBe(RoomStateEvent.Events);
    expect(HTTP_API_EVENT_SESSION_LOGGED_OUT).toBe(HttpApiEvent.SessionLoggedOut);
  });
});
