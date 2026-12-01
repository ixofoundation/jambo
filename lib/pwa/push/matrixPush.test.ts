import { afterEach, describe, expect, it, vi } from 'vitest';

import { listPushers, removePusher } from './matrixPush';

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

describe('listPushers', () => {
  it('lists only http pushers, with the access token', async () => {
    const calls = fakeFetch({
      'GET /_matrix/client/v3/pushers': {
        pushers: [
          { app_id: 'earth.ixo.jambo.web', pushkey: 'a', kind: 'http' },
          { app_id: 'mail', pushkey: 'b', kind: 'email' },
        ],
      },
    });
    const pushers = await listPushers(session);
    expect(pushers.map((p) => p.pushkey)).toEqual(['a']);
    expect(calls[0]).toMatchObject({ method: 'GET', auth: 'Bearer tok' });
  });

  it('never touches push rules: those are shared with every ixo app', async () => {
    const calls = fakeFetch({});
    await listPushers(session);
    await removePusher(session, { app_id: 'earth.ixo.jambo.web', pushkey: 'k' });
    expect(calls.some((c) => c.url.includes('/pushrules'))).toBe(false);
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
