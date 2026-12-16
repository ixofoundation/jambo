/**
 * Edge caching for the Jambo worker proxy (pages/api/yomaWorker/[...path].ts).
 *
 * Only the two public, unauthenticated reads every visitor makes are cached on
 * Vercel's CDN: the entity whitelist (GET /v1/entities) and an entity's
 * collection blacklist (GET /v1/collections/<entityDid>). Everything else
 * (admin calls, anything with an Authorization header, a query string, a
 * non-GET method, a non-200 answer or a Set-Cookie) is marked `private,
 * no-store`, so neither the CDN nor the browser keeps it.
 *
 * The CDN TTL goes in `Vercel-CDN-Cache-Control`, which Vercel consumes and
 * never forwards; the browser gets `max-age=0, must-revalidate`, so a reload
 * always asks the edge again.
 */

/** Query parameter the client adds to bypass the edge copy (after an admin
 *  write in this tab). The proxy strips it before calling the worker. */
export const FRESH_PARAM = '_fresh';

export const EDGE_CACHE_HEADERS = {
  'cache-control': 'public, max-age=0, must-revalidate',
  'vercel-cdn-cache-control': 'max-age=60, stale-while-revalidate=600',
} as const;

export const NO_STORE_HEADERS = {
  'cache-control': 'private, no-store',
} as const;

/** Upstream headers the proxy must never pass on as they are: the proxy alone
 *  decides what may be cached. */
export const CACHE_HEADER_NAMES = new Set(['cache-control', 'cdn-cache-control', 'vercel-cdn-cache-control', 'expires', 'pragma']);

export interface ProxyRequestInfo {
  method: string | undefined;
  /** Decoded catch-all segments, e.g. ['v1', 'entities']. */
  pathParts: string[];
  /** Raw query string without '?', '' when absent. */
  query: string;
  headers: Record<string, string | string[] | undefined>;
}

function isPublicReadPath(parts: string[]): boolean {
  if (parts.length === 2) return parts[0] === 'v1' && parts[1] === 'entities';
  if (parts.length === 3) return parts[0] === 'v1' && parts[1] === 'collections' && parts[2].length > 0;
  return false;
}

/** Whether this request may be answered from / stored in the edge cache. */
export function isCacheableRequest(req: ProxyRequestInfo): boolean {
  if (req.method !== 'GET') return false;
  if (req.query !== '') return false;
  if (req.headers.authorization !== undefined) return false;
  return isPublicReadPath(req.pathParts);
}

/** Cache headers for the proxied answer. */
export function cacheHeadersFor(
  req: ProxyRequestInfo,
  upstreamStatus: number,
  upstreamHasSetCookie: boolean,
): Record<string, string> {
  if (isCacheableRequest(req) && upstreamStatus === 200 && !upstreamHasSetCookie) return { ...EDGE_CACHE_HEADERS };
  return { ...NO_STORE_HEADERS };
}

/** Query string to forward to the worker: the bypass marker removed. */
export function forwardedQuery(query: string): string {
  if (!query) return '';
  const params = new URLSearchParams(query);
  if (!params.has(FRESH_PARAM)) return query;
  params.delete(FRESH_PARAM);
  return params.toString();
}
