/**
 * What the page keeps in IndexedDB for the service worker while push is on,
 * deleted when push goes off or on logout. Same database, store and keys as
 * the worker (sw/sw.js, PUSH_DB).
 *
 * - `support`: which rooms are DMs with support and who the support admins
 *   are, to word a push (sw/pushNotice.js). The worker can't ask Matrix.
 * - `pusher`: the homeserver, access token and pusher settings, so the worker
 *   can register a new subscription itself when the browser replaces it
 *   (sw/sw.js, renewPusher). The token is already on this phone in
 *   localStorage (utils/storage.ts); this is a second copy on the same origin.
 */

export type SupportSnapshot = {
  supportRoomIds: string[];
  adminIds: string[];
  dmRoomIds: string[];
};

const DB = 'jambo-push';
const STORE = 'kv';
const SUPPORT_KEY = 'support';
const PUSHER_KEY = 'pusher';

/** A pusher request without this browser's subscription (pushkey, endpoint, auth); the worker fills those in. */
export type PusherSettings = {
  app_id: string;
  app_display_name: string;
  device_display_name: string;
  kind: 'http';
  lang: string;
  append: false;
  data: Record<string, unknown>;
};

export type SavedPusher = {
  baseUrl: string;
  accessToken: string;
  pusher: PusherSettings;
};

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function write(key: string, value: unknown): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await open();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      if (value) tx.objectStore(STORE).put(value, key);
      else tx.objectStore(STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const saveSupportSnapshot = (snapshot: SupportSnapshot) => write(SUPPORT_KEY, snapshot);
export const savePusher = (saved: SavedPusher) => write(PUSHER_KEY, saved);

/** Push went off or the youth logged out: the worker keeps nothing. */
export async function clearPushStore(): Promise<void> {
  await write(SUPPORT_KEY, null);
  await write(PUSHER_KEY, null);
}
