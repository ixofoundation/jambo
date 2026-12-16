import { cleanUrlString } from '@utils/url';

export type IRequestResult<ReturnType> = Promise<{
  data?: ReturnType;
  error?: Error | unknown;
}>;

/**
 * Blocksync reads are public and carry no custom headers, so read queries go
 * out as GraphQL over GET: no CORS preflight, and the API answers with a weak
 * ETag + `Cache-Control: no-cache` (ixo-blocksync-api >= 1.4.0 / devnet
 * 1.1.0-develop.9, on all three networks since 16 Dec 2026). `cache:
 * 'no-cache'` makes the browser revalidate every time, so an answer read right
 * after the person's own write is never served from cache: an unchanged answer
 * costs a 304, a changed one comes back in full.
 *
 * POST (the old path, unchanged) is used for mutations/subscriptions, for URLs
 * longer than GQL_GET_MAX_URL_LENGTH, and as a fallback when GET fails.
 */

// nginx refuses request lines over its 8 kB header buffer; keep well below.
export const GQL_GET_MAX_URL_LENGTH = 6000;

// Set once an API shows it does not take GraphQL over GET (405/406, a redirect
// such as the old static 301, or a non-JSON answer); POST from then on.
let gqlGetUnsupported = false;

/** Test hook. */
export function resetGqlGetSupport(): void {
  gqlGetUnsupported = false;
}

function isQueryDocument(query: string): boolean {
  const body = query.replace(/#[^\n]*/g, '').trim();
  return body.startsWith('{') || /^query\b/.test(body);
}

export function gqlGetUrl(endpoint: string, query: string, variables?: Record<string, unknown>): string | null {
  if (!isQueryDocument(query)) return null;
  const params = new URLSearchParams({ query: query.trim() });
  if (variables) params.set('variables', JSON.stringify(variables));
  const url = `${endpoint}?${params.toString()}`;
  return url.length <= GQL_GET_MAX_URL_LENGTH ? url : null;
}

type GetOutcome<T> = { ok: true; data: T } | { ok: false; unsupported: boolean; threw?: boolean };

async function gqlGet<T>(url: string): Promise<GetOutcome<T>> {
  let response: Response;
  try {
    // No headers at all: a "simple" CORS request, so no preflight.
    response = await fetch(url, { method: 'GET', cache: 'no-cache', redirect: 'error' });
  } catch {
    // Network error, CORS refusal or a redirect (an API without GET support
    // answers 301): fetch cannot tell these apart. POST this one; if that POST
    // works, the host is up and GET is the problem (see gqlQuery).
    return { ok: false, unsupported: false, threw: true };
  }
  // A gateway error (e.g. an HTML 502 during a deploy) says nothing about GET.
  if (response.status >= 500) return { ok: false, unsupported: false };
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (response.status === 405 || response.status === 406 || !contentType.includes('json')) {
    return { ok: false, unsupported: true };
  }
  try {
    return { ok: true, data: (await response.json()) as T };
  } catch {
    return { ok: false, unsupported: false };
  }
}

export default async function gqlQuery<TReturn>(
  url: string,
  query: string,
  variables?: Record<string, unknown>,
): IRequestResult<TReturn> {
  const endpoint = cleanUrlString(url + '/graphql');
  try {
    let getThrew = false;
    if (!gqlGetUnsupported) {
      const getUrl = gqlGetUrl(endpoint, query, variables);
      if (getUrl) {
        const got = await gqlGet<TReturn>(getUrl);
        if (got.ok) return { data: got.data };
        if (got.unsupported) gqlGetUnsupported = true;
        getThrew = !!got.threw;
      }
    }
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    });
    // GET failed at the network level but POST to the same host answered:
    // GET is what does not work here, so stop paying for a failing request.
    if (getThrew) gqlGetUnsupported = true;
    const data = (await response.json()) as TReturn;

    return { data };
  } catch (error) {
    return { error: error as Error };
  }
}
