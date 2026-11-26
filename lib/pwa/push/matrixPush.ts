/**
 * The Matrix calls push needs: pushers and push rules (Phase 4, docs/pwa.md).
 *
 * Plain HTTP with the session's access token, not the SDK client, so logout
 * can use it after the client has stopped, and the tests can fake `fetch`.
 */

import { cleanUrlString } from '@utils/url';

export type MatrixSession = { baseUrl: string; accessToken: string; userId: string };

/** A pusher as the homeserver lists it. Other apps name theirs however they like. */
export type AccountPusher = {
  app_id: string;
  app_display_name: string;
  device_display_name: string;
  pushkey: string;
  kind: string;
};

export type PusherRequest = {
  app_id: string;
  app_display_name: string;
  device_display_name: string;
  pushkey: string;
  kind: 'http';
  lang: string;
  append: false;
  data: Record<string, unknown>;
};

/** One rule per shared support room, so the youth's pushes are support DMs only. */
export const MUTE_RULE_PREFIX = 'jambo.mute.';
export const muteRuleId = (roomId: string) => `${MUTE_RULE_PREFIX}${roomId}`;

export class MatrixPushError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function call<T>(session: MatrixSession, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(cleanUrlString(`${session.baseUrl}/_matrix/client/v3${path}`), {
    method,
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new MatrixPushError(`${method} ${path} failed: ${response.status}`, response.status);
  const text = await response.text();
  return (text ? JSON.parse(text) : {}) as T;
}

export async function listPushers(session: MatrixSession): Promise<AccountPusher[]> {
  const { pushers } = await call<{ pushers?: AccountPusher[] }>(session, 'GET', '/pushers');
  return (pushers ?? []).filter((p) => p.kind === 'http');
}

export const setPusher = (session: MatrixSession, pusher: PusherRequest) =>
  call(session, 'POST', '/pushers/set', pusher);

export const removePusher = (session: MatrixSession, pusher: { app_id: string; pushkey: string }) =>
  call(session, 'POST', '/pushers/set', { app_id: pusher.app_id, pushkey: pusher.pushkey, kind: null });

/**
 * An override rule, not a room rule: the server's default @room,
 * display-name and room-upgrade rules are override rules and run before room
 * rules. Override rules the user adds run before the server's defaults.
 */
export const muteRuleBody = (roomId: string) => ({
  conditions: [{ kind: 'event_match', key: 'room_id', pattern: roomId }],
  actions: [] as string[],
});

export const addMuteRule = (session: MatrixSession, roomId: string) =>
  call(session, 'PUT', `/pushrules/global/override/${encodeURIComponent(muteRuleId(roomId))}`, muteRuleBody(roomId));

export async function listMuteRules(session: MatrixSession): Promise<string[]> {
  const rules = await call<{ global?: { override?: Array<{ rule_id: string }> } }>(session, 'GET', '/pushrules/');
  return (rules.global?.override ?? []).map((r) => r.rule_id).filter((id) => id.startsWith(MUTE_RULE_PREFIX));
}

export async function removeMuteRules(session: MatrixSession): Promise<void> {
  const ids = await listMuteRules(session);
  await Promise.all(
    ids.map((id) =>
      call(session, 'DELETE', `/pushrules/global/override/${encodeURIComponent(id)}`).catch((err) => {
        if (err instanceof MatrixPushError && err.status === 404) return;
        throw err;
      }),
    ),
  );
}
