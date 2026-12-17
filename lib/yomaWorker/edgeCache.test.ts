import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  EDGE_CACHE_HEADERS,
  NO_STORE_HEADERS,
  cacheHeadersFor,
  forwardedQuery,
  isCacheableAnswer,
  isCacheableRequest,
} from './edgeCache';

const WORKER = 'https://jambo-worker.test';
const DID = 'did:ixo:entity:abc';

type Handler = (req: any, res: any) => Promise<unknown>;
let handler: Handler;

beforeAll(async () => {
  process.env.NEXT_PUBLIC_JAMBO_WORKER_URL = WORKER;
  handler = (await import('../../pages/api/yomaWorker/[...path]')).default as Handler;
});

function mockReq(method: string, url: string, headers: Record<string, string> = {}, body?: string) {
  const [pathname] = url.split('?');
  const pathParts = pathname.replace(/^\/api\/yomaWorker\//, '').split('/').map(decodeURIComponent);
  return {
    method,
    url,
    headers,
    query: { path: pathParts },
    async *[Symbol.asyncIterator]() {
      if (body) yield Buffer.from(body);
    },
  };
}

function mockRes() {
  const headers: Record<string, string> = {};
  const res: any = {
    statusCode: 0,
    headers,
    body: undefined as unknown,
    status(c: number) {
      res.statusCode = c;
      return res;
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    getHeaderNames() {
      return Object.keys(headers);
    },
    removeHeader(k: string) {
      delete headers[k.toLowerCase()];
    },
    end(b: unknown) {
      res.body = b;
    },
    json(b: unknown) {
      res.body = b;
    },
  };
  return res;
}

let upstreamCalls: Array<{ url: string; init: RequestInit }>;
let upstream: () => Response;

beforeEach(() => {
  upstreamCalls = [];
  upstream = () =>
    new Response(JSON.stringify({ data: { entities: [DID] } }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600, s-maxage=3600' },
    });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      upstreamCalls.push({ url, init });
      return upstream();
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

async function run(method: string, url: string, headers: Record<string, string> = {}, body?: string) {
  const res = mockRes();
  await handler(mockReq(method, url, headers, body), res);
  return res;
}

const expectCached = (res: any) => {
  expect(res.headers['cache-control']).toBe(EDGE_CACHE_HEADERS['cache-control']);
  expect(res.headers['vercel-cdn-cache-control']).toBe(EDGE_CACHE_HEADERS['vercel-cdn-cache-control']);
};
const expectNotCached = (res: any) => {
  expect(res.headers['cache-control']).toBe(NO_STORE_HEADERS['cache-control']);
  expect(res.headers['vercel-cdn-cache-control']).toBeUndefined();
  expect(res.headers['cdn-cache-control']).toBeUndefined();
};

describe('worker proxy edge cache', () => {
  it('caches the public whitelist read', async () => {
    const res = await run('GET', '/api/yomaWorker/v1/entities');
    expect(res.statusCode).toBe(200);
    expectCached(res);
    expect(upstreamCalls[0].url).toBe(`${WORKER}/v1/entities`);
  });

  it('caches the public collection blacklist read', async () => {
    const res = await run('GET', `/api/yomaWorker/v1/collections/${encodeURIComponent(DID)}`);
    expectCached(res);
  });

  it('never caches an authorised call, even to a public path', async () => {
    expectNotCached(await run('GET', '/api/yomaWorker/v1/entities', { authorization: 'Bearer secret' }));
    expectNotCached(await run('GET', '/api/yomaWorker/v1/admins/me', { authorization: 'Bearer secret' }));
    expectNotCached(await run('GET', '/api/yomaWorker/v1/claimonclaim/claims/x', { authorization: DID }));
  });

  it('never caches admin or other routes', async () => {
    expectNotCached(await run('GET', '/api/yomaWorker/v1/admins/me'));
    expectNotCached(await run('GET', '/api/yomaWorker/v1/collectiononcollection/c1'));
    expectNotCached(await run('GET', `/api/yomaWorker/v1/collections/${encodeURIComponent(DID)}/c1`));
    expectNotCached(await run('GET', '/api/yomaWorker/v1/entities/x'));
  });

  it('never caches non-GETs', async () => {
    for (const m of ['POST', 'DELETE', 'PUT', 'PATCH', 'HEAD', 'OPTIONS']) {
      const res = await run(m, '/api/yomaWorker/v1/entities', {}, m === 'POST' ? '{"entityDid":"x"}' : undefined);
      expectNotCached(res);
    }
  });

  it('never caches errors', async () => {
    for (const status of [201, 204, 304, 400, 401, 403, 404, 429, 500, 502, 503]) {
      upstream = () => new Response(status === 204 || status === 304 ? null : '{}', { status });
      const res = await run('GET', '/api/yomaWorker/v1/entities');
      expect(res.statusCode).toBe(status);
      expectNotCached(res);
    }
    upstream = () => {
      throw new Error('down');
    };
    const res = await run('GET', '/api/yomaWorker/v1/entities');
    expect(res.statusCode).toBe(502);
    expectNotCached(res);
  });

  it('never caches an answer that sets a cookie', async () => {
    upstream = () => new Response('{}', { status: 200, headers: { 'set-cookie': 'a=b' } });
    expectNotCached(await run('GET', '/api/yomaWorker/v1/entities'));
  });

  it('a query string (incl. the post-write bypass) is never cached, and the marker is not forwarded', async () => {
    const res = await run('GET', '/api/yomaWorker/v1/entities?_fresh=1');
    expectNotCached(res);
    expect(upstreamCalls[0].url).toBe(`${WORKER}/v1/entities`);
    const res2 = await run('GET', '/api/yomaWorker/v1/entities?a=1&_fresh=1');
    expectNotCached(res2);
    expect(upstreamCalls[1].url).toBe(`${WORKER}/v1/entities?a=1`);
    await run('GET', '/api/yomaWorker/v1/entities?a=1');
    expect(upstreamCalls[2].url).toBe(`${WORKER}/v1/entities?a=1`);
  });

  it('pure policy', () => {
    const base = { method: 'GET', pathParts: ['v1', 'entities'], query: '', headers: {} };
    expect(isCacheableRequest(base)).toBe(true);
    expect(isCacheableRequest({ ...base, method: undefined })).toBe(false);
    expect(isCacheableRequest({ ...base, headers: { authorization: '' } })).toBe(false);
    expect(cacheHeadersFor(base, 200, new Headers())).toEqual(EDGE_CACHE_HEADERS);
    expect(cacheHeadersFor(base, 404, new Headers())).toEqual(NO_STORE_HEADERS);
    expect(forwardedQuery('')).toBe('');
    expect(forwardedQuery('_fresh=1')).toBe('');
    expect(forwardedQuery('x=%2F')).toBe('x=%2F');
  });
});

describe('cache poisoning guards', () => {
  const sentHeaders = (i: number) => {
    const h = upstreamCalls[i].init.headers as Headers;
    const out: Record<string, string> = {};
    h.forEach((v, k) => (out[k] = v));
    return out;
  };

  it('a cacheable request forwards only the fixed header set, nothing from the caller', async () => {
    const res = await run('GET', '/api/yomaWorker/v1/entities', {
      'x-forwarded-host': 'evil.example',
      'x-forwarded-for': '1.2.3.4',
      origin: 'https://evil.example',
      'accept-language': 'xx',
      accept: 'text/html',
      'x-unknown-thing': 'boom',
      'user-agent': 'poison',
    });
    expectCached(res);
    expect(sentHeaders(0)).toEqual({ accept: 'application/json' });
  });

  it('a non-cacheable request keeps today\'s forwarding', async () => {
    const res = await run('GET', '/api/yomaWorker/v1/admins/me', {
      authorization: 'Bearer t',
      origin: 'https://jambo.test',
      'x-unknown-thing': 'kept',
    });
    expectNotCached(res);
    expect(sentHeaders(0)).toMatchObject({ authorization: 'Bearer t', origin: 'https://jambo.test', 'x-unknown-thing': 'kept' });
  });

  it('any identity header makes a public read non-cacheable (and it is forwarded as before)', async () => {
    for (const h of ['authorization', 'Authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-auth-token', 'x-access-token', 'x-matrix-token', 'x-did', 'x-admin']) {
      upstreamCalls = [];
      const res = await run('GET', '/api/yomaWorker/v1/entities', { [h]: 'v' });
      expectNotCached(res);
      expect(sentHeaders(0)[h.toLowerCase()]).toBe('v');
    }
  });

  it('upstream set-cookie, Vary other than accept-encoding, private or no-store are never cached', async () => {
    const cases: Array<[Record<string, string>, boolean]> = [
      [{ 'set-cookie': 'a=b' }, false],
      [{ vary: 'Origin' }, false],
      [{ vary: 'accept-encoding, Authorization' }, false],
      [{ vary: '*' }, false],
      [{ 'cache-control': 'private, max-age=60' }, false],
      [{ 'cache-control': 'no-store' }, false],
      [{ 'cache-control': 'public,no-store' }, false],
      [{ vary: 'Accept-Encoding' }, true],
      [{ 'cache-control': 'public, max-age=30' }, true],
      [{}, true],
    ];
    for (const [headers, cacheable] of cases) {
      expect(isCacheableAnswer(200, new Headers(headers))).toBe(cacheable);
      upstream = () => new Response('{"data":{}}', { status: 200, headers });
      const res = await run('GET', '/api/yomaWorker/v1/entities');
      if (cacheable) expectCached(res);
      else expectNotCached(res);
    }
  });

  it('only the exact paths are cached; other shapes pass through uncached', async () => {
    for (const url of [
      '/api/yomaWorker/v1/entities?x=1',
      '/api/yomaWorker/v1/entities?_fresh=1',
      '/api/yomaWorker/v1/collections/not-a-did',
      `/api/yomaWorker/v1/collections/${encodeURIComponent('did:ixo:entity:a/../b')}`,
      `/api/yomaWorker/v1/collections/${encodeURIComponent(DID)}?x=1`,
      '/api/yomaWorker/v1/collections',
      '/api/yomaWorker/v2/entities',
      '/api/yomaWorker/V1/entities',
    ]) {
      expectNotCached(await run('GET', url));
    }
  });

  it('CORS headers of a cached answer do not depend on the caller\'s origin', async () => {
    // A worker that reflects Origin, as many CORS setups do.
    upstream = () => {
      const seen = (upstreamCalls[upstreamCalls.length - 1].init.headers as Headers).get('origin');
      const h: Record<string, string> = { 'content-type': 'application/json' };
      if (seen) {
        h['access-control-allow-origin'] = seen;
        h['access-control-allow-credentials'] = 'true';
      } else {
        h['access-control-allow-origin'] = '*';
      }
      return new Response('{"data":{"entities":[]}}', { status: 200, headers: h });
    };
    const a = await run('GET', '/api/yomaWorker/v1/entities', { origin: 'https://evil.example' });
    const b = await run('GET', '/api/yomaWorker/v1/entities', { origin: 'https://other.example' });
    const c = await run('GET', '/api/yomaWorker/v1/entities');
    for (const r of [a, b, c]) {
      expectCached(r);
      expect(Object.keys(r.headers).filter((k) => k.startsWith('access-control-'))).toEqual([]);
      expect(r.headers.vary).toBeUndefined();
    }
    expect(a.headers).toEqual(b.headers);
    expect(b.headers).toEqual(c.headers);
  });
});

describe('client bypasses the edge copy after its own write', () => {
  it('retries a refused cookie-less public read once with cookies', async () => {
    vi.resetModules();
    const seen: Array<RequestCredentials | undefined> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        seen.push(init?.credentials);
        return seen.length === 1
          ? new Response('{}', { status: 401 })
          : new Response(JSON.stringify({ data: { entities: ['x'] } }), { status: 200 });
      }),
    );
    const client = await import('./client');
    const r = await client.listWhitelistedEntities();
    expect(r).toEqual({ ok: true, data: { entities: ['x'] } });
    expect(seen).toEqual(['omit', undefined]);
  });

  it('adds the marker to public reads after a write, not before', async () => {
    vi.resetModules();
    const urls: string[] = [];
    const creds: Array<RequestCredentials | undefined> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        urls.push(url);
        creds.push(init?.credentials);
        return new Response(JSON.stringify({ data: { entities: [] } }), { status: 200 });
      }),
    );
    const client = await import('./client');
    await client.listWhitelistedEntities();
    await client.getCollectionBlacklist(DID);
    await client.whitelistEntity(DID, 'token');
    await client.listWhitelistedEntities();
    await client.getCollectionBlacklist(DID);
    expect(urls).toEqual([
      '/api/yomaWorker/v1/entities',
      `/api/yomaWorker/v1/collections/${encodeURIComponent(DID)}`,
      '/api/yomaWorker/v1/entities',
      '/api/yomaWorker/v1/entities?_fresh=1',
      `/api/yomaWorker/v1/collections/${encodeURIComponent(DID)}?_fresh=1`,
    ]);
    // Public reads go without cookies (cacheable); the admin write keeps them.
    expect(creds).toEqual(['omit', 'omit', undefined, 'omit', 'omit']);
  });
});
