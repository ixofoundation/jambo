import { afterEach, describe, expect, it, vi } from 'vitest';

import { addMuteRule, muteRuleBody, muteRuleId, removeMuteRules, removePusher } from './matrixPush';

const session = { baseUrl: 'https://mx.example.org', accessToken: 'tok', userId: '@youth:example.org' };

function fakeFetch(responses: Record<string, unknown>) {
  const calls: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      calls.push({
        method,
        url,
        auth: (init.headers as Record<string, string>)?.Authorization,
        body: init.body ? JSON.parse(init.body as string) : undefined,
      });
      const key = `${method} ${new URL(url).pathname}`;
      return new Response(JSON.stringify(key in responses ? responses[key] : {}), { status: 200 });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('mute rule', () => {
  it('is an override rule matching the room id, with no actions', () => {
    expect(muteRuleId('!abc:x')).toBe('jambo.mute.!abc:x');
    expect(muteRuleBody('!abc:x')).toEqual({
      conditions: [{ kind: 'event_match', key: 'room_id', pattern: '!abc:x' }],
      actions: [],
    });
  });

  it('is PUT under global/override with the access token', async () => {
    const calls = fakeFetch({});
    await addMuteRule(session, '!abc:x');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'PUT',
      url: 'https://mx.example.org/_matrix/client/v3/pushrules/global/override/jambo.mute.!abc%3Ax',
      auth: 'Bearer tok',
      body: muteRuleBody('!abc:x'),
    });
  });

  it('removal deletes only JAMBO mute rules', async () => {
    const calls = fakeFetch({
      'GET /_matrix/client/v3/pushrules/': {
        global: {
          override: [{ rule_id: '.m.rule.master' }, { rule_id: 'jambo.mute.!a:x' }, { rule_id: 'someone.else' }],
        },
      },
    });
    await removeMuteRules(session);
    const deletes = calls.filter((c) => c.method === 'DELETE').map((c) => decodeURIComponent(c.url));
    expect(deletes).toEqual(['https://mx.example.org/_matrix/client/v3/pushrules/global/override/jambo.mute.!a:x']);
  });
});

describe('removePusher', () => {
  it('sets kind to null, which is how Matrix deletes a pusher', async () => {
    const calls = fakeFetch({});
    await removePusher(session, { app_id: 'earth.ixo.lite.web', pushkey: 'k' });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://mx.example.org/_matrix/client/v3/pushers/set',
      body: { app_id: 'earth.ixo.lite.web', pushkey: 'k', kind: null },
    });
  });
});
