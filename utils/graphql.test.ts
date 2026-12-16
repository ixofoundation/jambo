import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import gqlQuery, { GQL_GET_MAX_URL_LENGTH, gqlGetUrl, resetGqlGetSupport } from './graphql';

const BASE = 'https://devnet-blocksync-graphql.ixo.earth';
const ENDPOINT = `${BASE}/graphql`;

type Call = { url: string; init: RequestInit };

function json(body: unknown, status = 200, type = 'application/graphql-response+json') {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
}

let calls: Call[];
let answers: Array<(c: Call) => Response | Promise<Response>>;

beforeEach(() => {
  resetGqlGetSupport();
  calls = [];
  answers = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call = { url, init };
      calls.push(call);
      const next = answers.shift();
      if (!next) throw new Error('unexpected fetch');
      return next(call);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('gqlQuery transport', () => {
  it('sends a read query as GET with no headers, revalidating (never a long cache)', async () => {
    answers.push(() => json({ data: { entities: { nodes: [] } } }));
    const r = await gqlQuery(BASE, 'query { entities { nodes { id } } }', { id: 'did:ixo:entity:1' });
    expect(r).toEqual({ data: { data: { entities: { nodes: [] } } } });
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(init.method).toBe('GET');
    expect(init.headers).toBeUndefined(); // simple request: no preflight
    expect(init.body).toBeUndefined();
    expect(init.cache).toBe('no-cache'); // revalidate every time (ETag -> 304)
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe(ENDPOINT);
    expect(u.searchParams.get('query')).toBe('query { entities { nodes { id } } }');
    expect(JSON.parse(u.searchParams.get('variables')!)).toEqual({ id: 'did:ixo:entity:1' });
  });

  it('anonymous { ... } queries go by GET too', async () => {
    answers.push(() => json({ data: {} }));
    await gqlQuery(BASE, '\n  {\n    claims { nodes { claimId } }\n  }\n');
    expect(calls[0].init.method).toBe('GET');
    expect(new URL(calls[0].url).searchParams.has('variables')).toBe(false);
  });

  it('mutations go by POST exactly as before', async () => {
    answers.push(() => json({ data: {} }));
    await gqlQuery(BASE, 'mutation { x }');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ENDPOINT);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(calls[0].init.body).toBe(JSON.stringify({ query: 'mutation { x }' }));
  });

  it('long queries go by POST', async () => {
    const long = `query { ${'a '.repeat(GQL_GET_MAX_URL_LENGTH)} }`;
    expect(gqlGetUrl(ENDPOINT, long)).toBeNull();
    answers.push(() => json({ data: {} }));
    await gqlQuery(BASE, long);
    expect(calls.map((c) => c.init.method)).toEqual(['POST']);
  });

  it('falls back to POST when GET throws (network, CORS, redirect); POST working means GET is off for the session', async () => {
    answers.push(() => {
      throw new TypeError('Failed to fetch');
    });
    answers.push(() => json({ data: { a: 1 } }));
    const r = await gqlQuery(BASE, 'query { a }');
    expect(r).toEqual({ data: { data: { a: 1 } } });
    expect(calls.map((c) => c.init.method)).toEqual(['GET', 'POST']);
    expect(calls[1].init.body).toBe(JSON.stringify({ query: 'query { a }' }));

    answers.push(() => json({ data: { a: 2 } }));
    await gqlQuery(BASE, 'query { a }');
    expect(calls[2].init.method).toBe('POST');
  });

  it('when GET and POST both fail (offline), GET is tried again next time', async () => {
    answers.push(() => {
      throw new TypeError('offline');
    });
    answers.push(() => {
      throw new TypeError('offline');
    });
    answers.push(() => json({ data: {} }));
    await gqlQuery(BASE, 'query { a }');
    await gqlQuery(BASE, 'query { a }');
    expect(calls.map((c) => c.init.method)).toEqual(['GET', 'POST', 'GET']);
  });

  it('a 5xx on GET falls back to POST for that call only', async () => {
    answers.push(() => new Response('<html>bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    answers.push(() => json({ data: {} }));
    answers.push(() => json({ data: {} }));
    await gqlQuery(BASE, 'query { a }');
    await gqlQuery(BASE, 'query { a }');
    expect(calls.map((c) => c.init.method)).toEqual(['GET', 'POST', 'GET']);
  });

  it('an API without GET support (405 / non-JSON) switches to POST for the rest of the session', async () => {
    answers.push(() => new Response('', { status: 405 }));
    answers.push(() => json({ data: {} }));
    answers.push(() => json({ data: {} }));
    await gqlQuery(BASE, 'query { a }');
    await gqlQuery(BASE, 'query { b }');
    expect(calls.map((c) => c.init.method)).toEqual(['GET', 'POST', 'POST']);
  });

  it('a GraphQL error answered over GET is returned like the POST answer', async () => {
    const body = { errors: [{ message: 'bad field' }] };
    answers.push(() => json(body, 400));
    const r = await gqlQuery(BASE, 'query { nope }');
    expect(r).toEqual({ data: body });
    expect(calls).toHaveLength(1);
  });

  it('returns { error } when both GET and POST fail, as before', async () => {
    answers.push(() => {
      throw new TypeError('offline');
    });
    answers.push(() => {
      throw new TypeError('offline');
    });
    const r = await gqlQuery(BASE, 'query { a }');
    expect(r.error).toBeInstanceOf(TypeError);
  });

  it('cleans the endpoint like before (double slashes)', async () => {
    answers.push(() => json({ data: {} }));
    await gqlQuery(`${BASE}/`, 'query { a }');
    expect(calls[0].url.startsWith(`${ENDPOINT}?`)).toBe(true);
  });
});
