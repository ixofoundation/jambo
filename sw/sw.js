/* JAMBO service worker (source).
 *
 * scripts/build-sw.js copies this file to public/sw.js at build time and
 * replaces __SW_VERSION__ with the deploy's commit, so every deploy ships a
 * byte-different sw.js and the browser sees an update. public/sw.js is
 * generated: edit this file, not that one. See docs/pwa.md.
 *
 * What it caches (Phase 1, docs/pwa-plan.md):
 *  - /_next/static/*        cache first. Hashed file names never change, so a
 *                           chunk is downloaded once, across deploys.
 *  - pages (navigations)    network first; the last good copy if the network
 *                           fails or is very slow; /offline.html if there is
 *                           no copy. Pages are static shells (no
 *                           getServerSideProps), so they hold no user data.
 *  - /images, /icons, fonts stale-while-revalidate, capped.
 *  - images from other sites  (opportunity photos on IPFS / cellnode) saved
 *                           copy first, refreshed in the background, capped.
 *                           Fetched in CORS mode so the browser doesn't pad
 *                           each one to ~7MB of storage quota; a site that
 *                           refuses CORS is simply not cached.
 *
 * Push (Phase 4): shows support DM notifications and opens the DM on tap.
 * See the bottom of this file and sw/pushNotice.js.
 *
 * At install it also saves the main pages (WARM_PAGES), so the home-screen
 * app opens offline even on a page the user never opened in it.
 *
 * Never touched (straight to the network, as if there were no worker):
 *  /api, /auth (one-time sign-in codes), /cleanup (another app with its own
 *  worker), /ingest (analytics), and every other origin except Google Fonts.
 *  Balances, chain, Matrix, YellowCard and KYC calls are all cross-origin or
 *  under /api, so none of them are cached.
 */

const VERSION = '__SW_VERSION__';

const SHELL_CACHE = `jambo-shell-${VERSION}`;
const STATIC_CACHE = 'jambo-static-v1';
const PAGES_CACHE = 'jambo-pages-v1';
const ASSETS_CACHE = 'jambo-assets-v1';
// Wiped on logout (lib/pwa/userData.ts): it can hold the user's own avatar.
const IMAGES_CACHE = 'jambo-images-v1';
const OWN_CACHES = [SHELL_CACHE, STATIC_CACHE, PAGES_CACHE, ASSETS_CACHE, IMAGES_CACHE];

const OFFLINE_URL = '/offline.html';
const SHELL_FILES = [OFFLINE_URL, '/icons/icon-192.png', '/manifest.webmanifest'];

// Most entries each cache keeps. Oldest go first.
const LIMITS = { [STATIC_CACHE]: 250, [PAGES_CACHE]: 40, [ASSETS_CACHE]: 80, [IMAGES_CACHE]: 150 };

// Pages saved at install. Page HTML is the same for every user (no
// getServerSideProps), and each is only a few KB.
const WARM_PAGES = ['/', '/tasks', '/wallet', '/profile'];

// A cached page is shown when the network has not answered a page request in
// this long. 2G in a poor area often takes longer than this to give up.
const PAGE_TIMEOUT_MS = 6000;

const BYPASS_PREFIXES = ['/api/', '/auth', '/cleanup', '/ingest', '/sw.js'];
const FONT_ORIGINS = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  // No skipWaiting here: a new version waits until the user taps "Update"
  // (see the message handler), so it never swaps under an open claim form.
  event.waitUntil(
    (async () => {
      await (await caches.open(SHELL_CACHE)).addAll(SHELL_FILES);
      // Best effort: a page that fails to load must not stop the install.
      const pages = await caches.open(PAGES_CACHE);
      await Promise.allSettled(
        WARM_PAGES.map(async (path) => {
          const response = await fetch(path, { credentials: 'same-origin' });
          if (response.ok && response.type === 'basic') await pages.put(pageKey(self.location.origin + path), response);
        }),
      );
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names.filter((n) => n.startsWith('jambo-') && !OWN_CACHES.includes(n)).map((n) => caches.delete(n)),
      );
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data?.type === 'GET_VERSION') event.ports[0]?.postMessage(VERSION);
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (url.origin === self.location.origin) {
    if (BYPASS_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(p.endsWith('/') ? p : `${p}/`)))
      return;
    if (request.mode === 'navigate') return event.respondWith(page(event));
    if (url.pathname.startsWith('/_next/static/')) return event.respondWith(cacheFirst(request, STATIC_CACHE));
    if (url.pathname.startsWith('/images/') || url.pathname.startsWith('/icons/') || url.pathname === '/favicon.ico')
      return event.respondWith(staleWhileRevalidate(event, ASSETS_CACHE));
    return;
  }

  if (FONT_ORIGINS.includes(url.origin)) return event.respondWith(staleWhileRevalidate(event, ASSETS_CACHE));
  if (request.destination === 'image' && url.protocol === 'https:') return event.respondWith(remoteImage(event));
});

async function remoteImage(event) {
  const { request } = event;
  const cache = await caches.open(IMAGES_CACHE);
  const cached = await cache.match(request.url);
  const network = fetch(request.url, { mode: 'cors', credentials: 'omit' })
    .then(async (response) => {
      if (response.ok) {
        await cache.put(request.url, response.clone());
        trim(IMAGES_CACHE);
      }
      return response;
    })
    // No CORS on that site (or offline): load it the normal way, uncached.
    .catch(() => fetch(request).catch(() => undefined));
  if (cached) {
    event.waitUntil(network);
    return cached;
  }
  return (await network) || Response.error();
}

async function page(event) {
  const { request } = event;
  const cache = await caches.open(PAGES_CACHE);
  const key = pageKey(request.url);
  const cached = await cache.match(key);

  const network = (async () => {
    const response = (await event.preloadResponse) || (await fetch(request));
    if (response.ok && response.type === 'basic') {
      await cache.put(key, response.clone());
      trim(PAGES_CACHE);
    }
    return response;
  })();
  // Keep the cache update alive even when the cached copy answers first.
  event.waitUntil(network.catch(() => undefined));

  try {
    if (!cached) return await network;
    return await Promise.race([network, timeout(PAGE_TIMEOUT_MS).then(() => cached)]);
  } catch {
    return cached || (await caches.match(OFFLINE_URL));
  }
}

// Query strings (?yref=…, utm_*) are read by the page's script, not the
// server, so one copy per path is enough and keeps them out of the cache.
function pageKey(href) {
  const url = new URL(href);
  return url.origin + url.pathname;
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    await cache.put(request, response.clone());
    trim(cacheName);
  }
  return response;
}

async function staleWhileRevalidate(event, cacheName) {
  const { request } = event;
  const cache = await caches.open(cacheName);
  // Also look in the other caches: the offline page's icon is saved in the shell cache.
  const cached = (await cache.match(request)) || (await caches.match(request));
  const network = fetch(request)
    .then(async (response) => {
      if (response.ok || response.type === 'opaque') {
        await cache.put(request, response.clone());
        trim(cacheName);
      }
      return response;
    })
    .catch(() => undefined);
  if (cached) {
    event.waitUntil(network);
    return cached;
  }
  return (await network) || Response.error();
}

async function trim(cacheName) {
  const limit = LIMITS[cacheName];
  if (!limit) return;
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - limit))) await cache.delete(key);
}

function timeout(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* Push (Phase 4, docs/pwa.md). Support DMs only. The homeserver sends each
 * notification to Sygnal, which forwards it here. pushNoticeOf (sw/pushNotice.js,
 * pasted above this file at build time) decides the wording, using the support
 * snapshot the page keeps in IndexedDB. */

const PUSH_DB = 'jambo-push';
const PUSH_STORE = 'kv';
const SUPPORT_KEY = 'support';
const PUSH_ICON = '/icons/icon-192.png';

const PUSHER_KEY = 'pusher';

/** One value from the push store the page writes (lib/pwa/push/snapshot.ts). Null if missing or unreadable. */
function readPushStore(key) {
  return new Promise((resolve) => {
    const open = indexedDB.open(PUSH_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(PUSH_STORE);
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const read = db.transaction(PUSH_STORE, 'readonly').objectStore(PUSH_STORE).get(key);
        read.onsuccess = () => {
          db.close();
          resolve(read.result ?? null);
        };
        read.onerror = () => {
          db.close();
          resolve(null);
        };
      } catch {
        db.close();
        resolve(null);
      }
    };
  });
}

const readSupportSnapshot = () => readPushStore(SUPPORT_KEY);

async function showPush(event) {
  let message = {};
  try {
    message = event.data?.json() ?? {};
  } catch {
    message = {};
  }
  const notice = pushNoticeOf(message, await readSupportSnapshot());
  if (typeof notice.badge === 'number' && self.navigator?.setAppBadge) {
    await self.navigator.setAppBadge(notice.badge).catch(() => undefined);
  }
  // The user is looking at JAMBO already: the page shows the message itself.
  // Chrome doesn't add its own "updated in the background" notice while a
  // page of the site is visible, so skipping is allowed here.
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (windows.some((client) => client.visibilityState === 'visible')) return;
  await self.registration.showNotification(notice.title, {
    body: notice.body,
    tag: notice.tag,
    // A support DM buzzes even when it replaces the last one; the shared
    // "New message on ixo" notice never does.
    renotify: !notice.silent,
    silent: !!notice.silent,
    icon: PUSH_ICON,
    badge: PUSH_ICON,
    data: { href: notice.href, support: notice.support },
  });
}

async function openFromPush(href) {
  const url = new URL(href || '/', self.location.origin).href;
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
  if (open) {
    await open.focus().catch(() => undefined);
    // The page routes itself (components/Pwa/Push.tsx), so the app doesn't
    // reload and lose what's open. navigate() also fails on a page this
    // worker doesn't control yet.
    open.postMessage({ type: 'PUSH_OPEN', href: url });
    return;
  }
  await self.clients.openWindow(url);
}

self.addEventListener('push', (event) => {
  event.waitUntil(showPush(event));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openFromPush(event.notification.data?.href));
});

/** Sygnal's WebPush shape, the same as pusherRequest in lib/pwa/push/push.ts. */
function pusherOf(subscription, settings) {
  const keys = subscription.keys || {};
  return {
    ...settings,
    pushkey: keys.p256dh || '',
    data: { ...settings.data, endpoint: subscription.endpoint || '', auth: keys.auth || '' },
  };
}

/**
 * The browser replaced the subscription, often while yoma is closed. Register
 * the new one with the homeserver here, with what the page saved while push
 * was on (lib/pwa/push/snapshot.ts), and take the old pusher off. Without
 * this, support messages stop until yoma is next opened. Open pages are told
 * too: if this fails (token expired), the page fixes it (keepPush).
 */
async function renewPusher(oldSubscription, newSubscription) {
  try {
    const saved = await readPushStore(PUSHER_KEY);
    if (!saved || !saved.baseUrl || !saved.accessToken || !saved.pusher) return;
    const key = oldSubscription?.options?.applicationServerKey;
    const fresh =
      newSubscription ||
      (key
        ? await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
        : null);
    if (!fresh) return;
    const set = (body) =>
      fetch(`${saved.baseUrl.replace(/\/+$/, '')}/_matrix/client/v3/pushers/set`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${saved.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then((response) => {
        if (!response.ok) throw new Error(`pushers/set ${response.status}`);
      });
    await set(pusherOf(fresh.toJSON(), saved.pusher));
    const oldKey = oldSubscription?.toJSON?.().keys?.p256dh;
    if (oldKey) await set({ app_id: saved.pusher.app_id, pushkey: oldKey, kind: null }).catch(() => undefined);
  } catch (err) {
    console.info('[sw] push renewal failed, the page will retry', err?.message);
  }
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    renewPusher(event.oldSubscription, event.newSubscription).then(() =>
      self.clients
        .matchAll({ type: 'window' })
        .then((windows) => windows.forEach((client) => client.postMessage({ type: 'PUSH_SUBSCRIPTION_CHANGED' }))),
    ),
  );
});
