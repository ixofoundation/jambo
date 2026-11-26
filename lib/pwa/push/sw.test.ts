import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

// Runs the worker's push code as the browser would: sw/pushNotice.js pasted
// above sw/sw.js (what scripts/build-sw.js writes), in a fake worker scope.
const file = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const source = `${file('../../../sw/pushNotice.js')}\n${file('../../../sw/sw.js').replace(/__SW_VERSION__/g, 'test')}`;

type Handler = (event: any) => void;

function fakeIndexedDb(snapshot: unknown) {
  return {
    open() {
      const request: any = {};
      setTimeout(() => {
        request.result = {
          close() {},
          transaction: () => ({
            objectStore: () => ({
              get() {
                const read: any = { result: snapshot };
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

function worker({ snapshot = null as unknown, windows = [] as any[] } = {}) {
  const handlers: Record<string, Handler> = {};
  const showNotification = vi.fn(async () => undefined);
  const openWindow = vi.fn(async () => null);
  const setAppBadge = vi.fn(async () => undefined);
  const self = {
    location: { origin: 'https://jambo.test' },
    addEventListener: (type: string, fn: Handler) => {
      handlers[type] = fn;
    },
    registration: { showNotification },
    clients: { matchAll: async () => windows, openWindow },
    navigator: { setAppBadge },
  };
  vm.runInNewContext(source, { self, indexedDB: fakeIndexedDb(snapshot), URL, console, setTimeout });

  async function fire(type: string, event: Record<string, unknown>) {
    let work: Promise<unknown> = Promise.resolve();
    handlers[type]({ ...event, waitUntil: (p: Promise<unknown>) => (work = p) });
    await work;
  }
  return { fire, showNotification, openWindow, setAppBadge };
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
