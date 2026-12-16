import type { NextApiRequest, NextApiResponse } from 'next';

import {
  CACHE_HEADER_NAMES,
  CACHEABLE_UPSTREAM_HEADERS,
  cacheHeadersFor,
  forwardedQuery,
  isCacheableRequest,
  isDroppedFromCachedAnswer,
  NO_STORE_HEADERS,
} from 'lib/yomaWorker/edgeCache';

const JAMBO_WORKER_URL = (process.env.NEXT_PUBLIC_JAMBO_WORKER_URL || '').trim().replace(/\/+$/, '');

export const config = {
  api: { bodyParser: false },
};

const HOP_BY_HOP_REQ = new Set(['host', 'connection', 'content-length', 'accept-encoding']);
const HOP_BY_HOP_RES = new Set(['transfer-encoding', 'connection', 'content-encoding', 'content-length']);

async function readBody(req: NextApiRequest): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!JAMBO_WORKER_URL) {
    res.setHeader('cache-control', NO_STORE_HEADERS['cache-control']);
    return res.status(500).json({ error: 'Jambo worker not configured (NEXT_PUBLIC_JAMBO_WORKER_URL missing)' });
  }

  const pathParts = (req.query.path as string[] | undefined) ?? [];
  const rawQuery = req.url?.includes('?') ? req.url.split('?')[1] : '';
  const fwdQuery = forwardedQuery(rawQuery);
  const qs = fwdQuery ? '?' + fwdQuery : '';
  const cacheInfo = { method: req.method, pathParts, query: rawQuery, headers: req.headers };
  // Next decodes the catch-all segments; re-encode so a segment containing an
  // encoded "/" (or similar) can't address a different upstream route.
  const targetUrl = `${JAMBO_WORKER_URL}/${pathParts.map(encodeURIComponent).join('/')}${qs}`;

  // A cacheable answer is shared by everybody, so its request carries a fixed
  // header set and nothing from the caller; other requests forward as before.
  const cacheable = isCacheableRequest(cacheInfo);
  const headers = new Headers();
  if (cacheable) {
    for (const [k, v] of Object.entries(CACHEABLE_UPSTREAM_HEADERS)) headers.set(k, v);
  } else {
    for (const [k, v] of Object.entries(req.headers)) {
      if (!v) continue;
      if (HOP_BY_HOP_REQ.has(k.toLowerCase())) continue;
      headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    }
  }

  try {
    const body = await readBody(req);
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: body as any,
    });

    res.status(upstream.status);
    upstream.headers.forEach((v, k) => {
      if (HOP_BY_HOP_RES.has(k.toLowerCase())) return;
      if (CACHE_HEADER_NAMES.has(k.toLowerCase())) return;
      res.setHeader(k, v);
    });
    // Only public whitelist/blacklist reads may sit on the CDN (lib/yomaWorker/edgeCache).
    const cacheHeaders = cacheHeadersFor(cacheInfo, upstream.status, upstream.headers);
    if (cacheHeaders['vercel-cdn-cache-control']) {
      for (const name of res.getHeaderNames()) if (isDroppedFromCachedAnswer(name)) res.removeHeader(name);
    }
    for (const [k, v] of Object.entries(cacheHeaders)) res.setHeader(k, v);

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.end(buf);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[yomaWorker-proxy] error proxying', req.method, targetUrl, '-', message);
    for (const [k, v] of Object.entries(NO_STORE_HEADERS)) res.setHeader(k, v);
    res.status(502).json({ error: `Jambo worker proxy error: ${message}` });
  }
}
