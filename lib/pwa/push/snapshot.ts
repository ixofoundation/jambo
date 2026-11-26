/**
 * The support snapshot the service worker reads to word a push
 * (sw/pushNotice.js): which rooms are DMs with support and who the support
 * admins are. The worker can't ask Matrix, so the page keeps this up to date
 * while push is on, and deletes it when push goes off or on logout.
 *
 * Same database, store and key as the worker (sw/sw.js, PUSH_DB).
 */

export type SupportSnapshot = {
  supportRoomIds: string[];
  adminIds: string[];
  dmRoomIds: string[];
};

const DB = 'jambo-push';
const STORE = 'kv';
const KEY = 'support';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function write(value: SupportSnapshot | null): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await open();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      if (value) tx.objectStore(STORE).put(value, KEY);
      else tx.objectStore(STORE).delete(KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const saveSupportSnapshot = (snapshot: SupportSnapshot) => write(snapshot);
export const clearSupportSnapshot = () => write(null);
