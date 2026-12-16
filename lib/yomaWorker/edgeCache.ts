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

/**
 * The CDN cache key ignores request headers, so a cacheable request must not
 * let the caller shape the answer: the worker gets exactly these headers and
 * nothing from the client (no Origin, X-Forwarded-*, Accept-Language, ...).
 */
export const CACHEABLE_UPSTREAM_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  accept: 'application/json',
});

/**
 * Request headers that carry identity or admin rights. Any of them makes the
 * request non-cacheable (and it is forwarded as today). The Jambo client sends
 * identity only in Authorization (Bearer Matrix token, or the agent DID); the
 * others are listed so that a future caller using them is never cached. The
 * worker source is not in this repo: correctness of the cached path does not
 * depend on this list, because a cacheable request forwards no client header.
 */
export const IDENTITY_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'x-matrix-token',
  'x-did',
  'x-admin',
]);

/** Response headers dropped from a cached answer: it is served same-origin to
 *  everybody, so nothing caller-specific (CORS reflection, Vary) may ride along. */
export function isDroppedFromCachedAnswer(name: string): boolean {
  const n = name.toLowerCase();
  return n.startsWith('access-control-') || n === 'vary' || n === 'set-cookie';
}

// An entity DID as the client sends it (lib/yomaWorker/client.ts encodes it).
const DID_SEGMENT = /^did:[a-z0-9]+:[A-Za-z0-9._:-]+$/;

export interface ProxyRequestInfo {
  method: string | undefined;
  /** Decoded catch-all segments, e.g. ['v1', 'entities']. */
  pathParts: string[];
  /** Raw query string without '?', '' when absent. */
  query: string;
  headers: Record<string, string | string[] | undefined>;
}

/** Exactly two paths, no query parameters at all. */
function isPublicReadPath(parts: string[]): boolean {
  if (parts.length === 2) return parts[0] === 'v1' && parts[1] === 'entities';
  if (parts.length === 3) return parts[0] === 'v1' && parts[1] === 'collections' && DID_SEGMENT.test(parts[2]);
  return false;
}

/** Whether this request may be answered from / stored in the edge cache. */
export function isCacheableRequest(req: ProxyRequestInfo): boolean {
  if (req.method !== 'GET') return false;
  if (req.query !== '') return false;
  for (const name of Object.keys(req.headers)) {
    if (IDENTITY_HEADERS.has(name.toLowerCase())) return false;
  }
  return isPublicReadPath(req.pathParts);
}

/** Whether the worker's answer itself allows a shared cache to keep it. */
export function isCacheableAnswer(status: number, headers: Headers): boolean {
  if (status !== 200) return false;
  if (headers.has('set-cookie')) return false;
  const vary = headers.get('vary');
  if (vary) {
    const fields = vary.split(',').map((f) => f.trim().toLowerCase()).filter(Boolean);
    if (fields.some((f) => f !== 'accept-encoding')) return false;
  }
  const cc = (headers.get('cache-control') || '').toLowerCase();
  if (/(^|[\s,])(private|no-store)([\s,=]|$)/.test(cc)) return false;
  return true;
}

/** Cache headers for the proxied answer. */
export function cacheHeadersFor(req: ProxyRequestInfo, upstreamStatus: number, upstreamHeaders: Headers): Record<string, string> {
  if (isCacheableRequest(req) && isCacheableAnswer(upstreamStatus, upstreamHeaders)) return { ...EDGE_CACHE_HEADERS };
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
