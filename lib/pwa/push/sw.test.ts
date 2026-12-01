import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

// Runs the worker's push code as the browser would: sw/pushNotice.js pasted
// above sw/sw.js (what scripts/build-sw.js writes), in a fake worker scope.
const file = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const source = `${file('../../../sw/pushNotice.js')}\n${file('../../../sw/sw.js').replace(/__SW_VERSION__/g, 'test')}`;

type Handler = (event: any) => void;

function fakeIndexedDb(store: Record<string, unknown>) {
  return {
    open() {
      const request: any = {};
      setTimeout(() => {
        request.result = {
          close() {},
          transaction: () => ({
            objectStore: () => ({
              get(key: string) {
                const read: any = { result: store[key] ?? null };
                setTimeout(() => read.onsuccess?.());
                return read;
              },
            }),
          }),
        };
        request.onsuccess?.();
      });
      return request;
    },
  };
}

function worker({
  snapshot = null as unknown,
  saved = null as unknown,
  windows = [] as any[],
  fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}', { status: 200 })),
  subscribe = vi.fn(async () => null as unknown),
} = {}) {
  const handlers: Record<string, Handler> = {};
  const showNotification = vi.fn(async () => undefined);
  const openWindow = vi.fn(async () => null);
  const setAppBadge = vi.fn(async () => undefined);
  const self = {
    location: { origin: 'https://jambo.test' },
    addEventListener: (type: string, fn: Handler) => {
      handlers[type] = fn;
    },
    registration: { showNotification, pushManager: { subscribe } },
    clients: { matchAll: async () => windows, openWindow },
    navigator: { setAppBadge },
  };
  vm.runInNewContext(source, {
    self,
    indexedDB: fakeIndexedDb({ support: snapshot, pusher: saved }),
    fetch,
    URL,
    console,
    setTimeout,
  });

  async function fire(type: string, event: Record<string, unknown>) {
    let work: Promise<unknown> = Promise.resolve();
    handlers[type]({ ...event, waitUntil: (p: Promise<unknown>) => (work = p) });
    await work;
  }
  return { fire, showNotification, openWindow, setAppBadge, fetch, subscribe };
}

const pushOf = (payload: unknown) => ({ data: { json: () => payload } });
const snapshot = { supportRoomIds: ['!s:x'], adminIds: ['@agent:x'], dmRoomIds: ['!dm:x'] };

describe('service worker push', () => {
  it('shows a support DM, tagged by room, and sets the badge', async () => {
    const w = worker({ snapshot });
    await w.fire(
      'push',
      pushOf({
        room_id: '!dm:x',
        sender: '@agent:x',
        sender_display_name: 'Thandi',
        type: 'm.room.message',
        content: { body: 'Hello' },
        unread: 3,
      }),
    );
    expect(w.showNotification).toHaveBeenCalledWith(
      'Thandi',
      expect.objectContaining({
        body: 'Hello',
        tag: '!dm:x',
        data: { href: '/profile/support?dm=!dm%3Ax', support: true },
      }),
    );
    expect(w.setAppBadge).toHaveBeenCalledWith(3);
  });

  it('shows chats yoma cannot open as one silent notice', async () => {
    const w = worker({ snapshot });
    await w.fire(
      'push',
      pushOf({ room_id: '!s:x', sender: '@agent:x', type: 'm.room.message', content: { body: '@room hi' } }),
    );
    expect(w.showNotification).toHaveBeenCalledWith(
      'New message on ixo',
      expect.objectContaining({ tag: 'jambo-other', silent: true, renotify: false }),
    );
  });

  it('still shows something for a push it cannot read', async () => {
    const w = worker();
    await w.fire('push', { data: { json: () => JSON.parse('not json') } });
    expect(w.showNotification).toHaveBeenCalledWith('New message on ixo', expect.anything());
  });

  it('shows nothing while yoma is on screen', async () => {
    const w = worker({ snapshot, windows: [{ visibilityState: 'visible', url: 'https://jambo.test/' }] });
    await w.fire('push', pushOf({ room_id: '!dm:x', sender: '@agent:x', type: 'm.room.message' }));
    expect(w.showNotification).not.toHaveBeenCalled();
  });

  it('a tap opens the DM when yoma is closed', async () => {
    const w = worker();
    const close = vi.fn();
    await w.fire('notificationclick', { notification: { close, data: { href: '/profile/support?dm=!dm%3Ax' } } });
    expect(close).toHaveBeenCalled();
    expect(w.openWindow).toHaveBeenCalledWith('https://jambo.test/profile/support?dm=!dm%3Ax');
  });

  it('a tap with yoma open focuses it and tells the page where to go', async () => {
    const focus = vi.fn(async () => undefined);
    const postMessage = vi.fn();
    const w = worker({ windows: [{ url: 'https://jambo.test/wallet', focus, postMessage }] });
    await w.fire('notificationclick', { notification: { close() {}, data: { href: '/profile/support' } } });
    expect(focus).toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith({ type: 'PUSH_OPEN', href: 'https://jambo.test/profile/support' });
    expect(w.openWindow).not.toHaveBeenCalled();
  });
});

const subscriptionOf = (p256dh: string) => ({
  options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
  toJSON: () => ({ endpoint: `https://push.example/${p256dh}`, keys: { p256dh, auth: `auth-${p256dh}` } }),
});

const saved = {
  baseUrl: 'https://mx.example.org/',
  accessToken: 'tok',
  pusher: {
    app_id: 'earth.ixo.jambo.web',
    app_display_name: 'JAMBO yoma',
    device_display_name: 'Chrome on Android',
    kind: 'http',
    lang: 'en',
    append: false,
    data: { url: 'https://sygnal.ixo.world/_matrix/push/v1/notify', events_only: true },
  },
};

const bodies = (fetch: ReturnType<typeof vi.fn>) =>
  fetch.mock.calls.map(([url, init]: any) => ({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) }));

describe('service worker subscription change', () => {
  it('registers the new subscription and removes the old pusher, then tells open pages', async () => {
    const postMessage = vi.fn();
    const w = worker({ saved, windows: [{ url: 'https://jambo.test/', postMessage }] });
    await w.fire('pushsubscriptionchange', {
      oldSubscription: subscriptionOf('OLD'),
      newSubscription: subscriptionOf('NEW'),
    });
    expect(bodies(w.fetch)).toEqual([
      {
        url: 'https://mx.example.org/_matrix/client/v3/pushers/set',
        auth: 'Bearer tok',
        body: {
          ...saved.pusher,
          pushkey: 'NEW',
          data: { ...saved.pusher.data, endpoint: 'https://push.example/NEW', auth: 'auth-NEW' },
        },
      },
      {
        url: 'https://mx.example.org/_matrix/client/v3/pushers/set',
        auth: 'Bearer tok',
        body: { app_id: 'earth.ixo.jambo.web', pushkey: 'OLD', kind: null },
      },
    ]);
    expect(postMessage).toHaveBeenCalledWith({ type: 'PUSH_SUBSCRIPTION_CHANGED' });
  });

  it('subscribes again with the old key when the browser gives no new subscription', async () => {
    const subscribe = vi.fn(async () => subscriptionOf('NEW') as unknown);
    const w = worker({ saved, subscribe });
    await w.fire('pushsubscriptionchange', { oldSubscription: subscriptionOf('OLD'), newSubscription: null });
    expect(subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }));
    expect(bodies(w.fetch)[0].body.pushkey).toBe('NEW');
  });

  it('does nothing on its own when push was never turned on here, but still tells the page', async () => {
    const postMessage = vi.fn();
    const w = worker({ windows: [{ url: 'https://jambo.test/', postMessage }] });
    await w.fire('pushsubscriptionchange', {
      oldSubscription: subscriptionOf('OLD'),
      newSubscription: subscriptionOf('NEW'),
    });
    expect(w.fetch).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith({ type: 'PUSH_SUBSCRIPTION_CHANGED' });
  });

  it('leaves the old pusher alone and lets the page retry when the homeserver refuses the new one', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 401 }));
    const postMessage = vi.fn();
    const w = worker({ saved, fetch, windows: [{ url: 'https://jambo.test/', postMessage }] });
    await w.fire('pushsubscriptionchange', {
      oldSubscription: subscriptionOf('OLD'),
      newSubscription: subscriptionOf('NEW'),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ type: 'PUSH_SUBSCRIPTION_CHANGED' });
  });
});
