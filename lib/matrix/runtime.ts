/**
 * The Matrix runtime: everything that needs matrix-js-sdk or the crypto wasm at run time.
 *
 * Loaded only through `lib/matrix/runtimeLoader` (one dynamic import), never imported statically
 * by app code, so the SDK (and its crypto wasm) stays out of the app shell. The shell-side names
 * in `@utils/matrix` (`createMatrixClient`, `mxLogin`, `stopAllMatrixClients`, ...) delegate here.
 *
 * The code below moved here unchanged from `utils/matrix.ts`.
 */
// Must run before any Matrix SDK module: the SDK calls Promise.withResolvers (Chrome 119,
// Safari 17.4) while it starts. ES module imports evaluate in order, so this goes first.
import './promiseWithResolvers';
import { ClientEvent, createClient, IndexedDBStore, SyncState } from 'matrix-js-sdk';
import type { MatrixClient, SyncStateData } from 'matrix-js-sdk';
import { initAsync as initCryptoWasm } from '@matrix-org/matrix-sdk-crypto-wasm';

import cons, { cryptoDbPrefixForDevice, LEGACY_CRYPTO_DB_PREFIX } from '@constants/matrix';
import { secureSave } from '@utils/storage';
import { secret } from '@utils/secrets';
import { cacheSecretStorageKey, getSecretStorageKey } from '@utils/secretStorageKeys';
import { cleanUrlString } from '@utils/url';
import {
  cryptoDbNames,
  deleteIndexedDB,
  getBaseUrl,
  isCryptoStoreMismatchError,
  MatrixSessionInvalidError,
  normalizeUsername,
  sweepStaleCryptoDatabases,
  updateLocalStore,
} from '@utils/matrix';

// SDK helpers the shell modules call on demand (secret storage keys, encryption repair).
export { deriveRecoveryKeyFromPassphrase } from 'matrix-js-sdk/lib/crypto-api/key-passphrase';
export { calculateKeyCheck, trimTrailingEquals } from 'matrix-js-sdk/lib/secret-storage';

/**
 * Start downloading and compiling the crypto wasm now, so it overlaps other work (the Matrix
 * login, opening the sync store). `initRustCrypto` later awaits the same, memoised, promise.
 * Errors are left to `initRustCrypto`, which reports them where they are handled today.
 */
export function preloadCryptoWasm(): void {
  initCryptoWasm().catch(() => undefined);
}

// =================================================================================================
// AUTH
// =================================================================================================
interface AuthResponse {
  accessToken: string;
  deviceId: string;
  userId: string;
  baseUrl: string;
}
export const mxLogin = async (
  { homeServerUrl, username, password }: { homeServerUrl: string; username: string; password: string },
  localMatrix = false,
) => {
  let mxHomeServerUrl = homeServerUrl;
  let mxUsername = username;
  const mxIdMatch = mxUsername.match(/^@(.+):(.+\..+)$/);
  if (mxIdMatch) {
    mxUsername = mxIdMatch[1] as string;
    mxHomeServerUrl = mxIdMatch[2] as string;
    mxHomeServerUrl = localMatrix ? mxHomeServerUrl : await getBaseUrl(mxHomeServerUrl);
  }

  try {
    const client = createTemporaryClient(mxHomeServerUrl);
    const response = await client.loginRequest({
      type: 'm.login.password',
      identifier: {
        type: 'm.id.user',
        user: normalizeUsername(mxUsername),
      },
      password,
      initial_device_display_name: cons.DEVICE_DISPLAY_NAME,
    });
    const data: AuthResponse = {
      accessToken: response.access_token,
      deviceId: response.device_id,
      userId: response.user_id,
      baseUrl: localMatrix ? mxHomeServerUrl : response?.well_known?.['m.homeserver']?.base_url || client.baseUrl,
    };
    updateLocalStore(data.accessToken, data.deviceId, data.userId, data.baseUrl);
    return data;
  } catch (error) {
    let msg = (error as any).message;
    if (msg === 'Unknown message') {
      msg = 'Please check your credentials';
    }
    console.error(`mxLogin::`, msg);
    throw new Error(msg);
  }
};

// =================================================================================================
// CLIENT
// =================================================================================================
/**
 * Every client `createMatrixClient` created in this tab, with its sync store. A client that failed
 * to start stays reachable here so it can always be stopped: a running client (or an
 * initialised OlmMachine) keeps the crypto store open and blocks deleting it at sign-out.
 */
interface ManagedClient {
  client: MatrixClient;
  store: IndexedDBStore;
  syncListener?: (state: SyncState, prevState: SyncState | null, data?: SyncStateData) => void;
  /** Rejects a start that is still waiting for the first sync. */
  abortStart?: (err: Error) => void;
  stopped: boolean;
}
const managedClients = new Set<ManagedClient>();

/**
 * Stop one managed client and close its stores. Idempotent, and meant to be called again by a
 * start that was disposed midway: an `initRustCrypto()` or `startup()` that completes after the
 * first call opens handles that only a second stop/close releases.
 */
async function disposeManagedClient(entry: ManagedClient) {
  managedClients.delete(entry);
  entry.stopped = true;
  if (entry.syncListener) {
    entry.client.removeListener(ClientEvent.Sync, entry.syncListener);
    entry.syncListener = undefined;
  }
  if (entry.abortStart) {
    entry.abortStart(new Error('Data Store client was stopped while starting'));
    entry.abortStart = undefined;
  }
  try {
    // Also stops the rust crypto backend, which closes the OlmMachine and its crypto store.
    entry.client.stopClient();
  } catch (err) {
    console.warn('Matrix stopClient error:', err);
  }
  try {
    // destroy() only closes the sync store's IndexedDB connection; deleteAllData() would wipe it.
    await entry.store.destroy();
  } catch (err) {
    console.warn('Matrix sync store close error:', err);
  }
}

/** Stop a client created by `createMatrixClient` and close its stores (no server call). */
export async function stopMatrixClient(client: MatrixClient) {
  const entry = Array.from(managedClients).find((e) => e.client === client);
  if (entry) {
    await disposeManagedClient(entry);
    return;
  }
  try {
    client.stopClient();
  } catch (err) {
    console.warn('Matrix stopClient error:', err);
  }
}

/** Stop every client this tab created (running or failed) and close their stores. */
export async function stopAllMatrixClients() {
  await Promise.all(Array.from(managedClients).map((entry) => disposeManagedClient(entry)));
}

/**
 * Creates a temporary matrix client, used for matrix login or registration to get access tokens
 * @param homeServerUrl - the home server url to instantiate the matrix client
 * @returns matrix client
 */
export function createTemporaryClient(homeServerUrl: string) {
  if (!homeServerUrl) {
    throw new Error('Data Store server address is missing.');
  }
  return createClient({
    baseUrl: cleanUrlString(homeServerUrl),
  });
}

export async function createMatrixClient(): Promise<MatrixClient> {
  return createMatrixClientOnce(false);
}

async function createMatrixClientOnce(isSelfHealRetry: boolean): Promise<MatrixClient> {
  const homeServerUrl = secret.baseUrl;
  const accessToken = secret.accessToken;
  const userId = secret.userId;
  const deviceId = secret.deviceId;

  if (!homeServerUrl || !accessToken || !userId || !deviceId) {
    throw new Error('Data Store session is missing. Please sign in again.');
  }

  // Sessions saved before per-device store names have no prefix and keep the legacy shared store.
  const cryptoDatabasePrefix: string = secret.cryptoDbPrefix ?? LEGACY_CRYPTO_DB_PREFIX;
  // Garbage-collect crypto stores of earlier devices before opening anything (fire-and-forget).
  sweepStaleCryptoDatabases(cryptoDatabasePrefix);

  const indexedDBStore = new IndexedDBStore({
    indexedDB: global.indexedDB,
    dbName: 'matrix-sync-store',
  });
  // const legacyCryptoStore = new IndexedDBCryptoStore()

  const mxClient = createClient({
    baseUrl: cleanUrlString(homeServerUrl),
    accessToken,
    userId,
    store: indexedDBStore,
    // cryptoStore: legacyCryptoStore,
    deviceId,
    timelineSupport: true,
    cryptoCallbacks: {
      getSecretStorageKey: getSecretStorageKey,
      cacheSecretStorageKey: cacheSecretStorageKey,
    },
    verificationMethods: ['m.sas.v1'],
  });
  const entry: ManagedClient = { client: mxClient, store: indexedDBStore, stopped: false };
  managedClients.add(entry);
  // stopAllMatrixClients() may run while this function awaits (sign-out, lock lost).
  const throwIfStopped = () => {
    if (entry.stopped) throw new Error('Data Store client was stopped while starting');
  };

  try {
    preloadCryptoWasm();
    await indexedDBStore.startup();
    throwIfStopped();
    try {
      await mxClient.initRustCrypto({ cryptoDatabasePrefix });
    } catch (err) {
      if (!isSelfHealRetry && isCryptoStoreMismatchError(err)) {
        const devicePrefix = cryptoDbPrefixForDevice(deviceId);
        if (devicePrefix !== cryptoDatabasePrefix) {
          // The store under this name belongs to another device (e.g. a sign-out could not delete
          // it). Move this device to its own store name and start again. The failed init leaks a
          // handle on the old store until the page goes away, but the retry opens a different
          // database, so no reload is needed.
          console.warn(
            `Data Store crypto store "${cryptoDatabasePrefix}" belongs to another device; ` +
              `switching device ${deviceId} to "${devicePrefix}" and retrying once.`,
            err,
          );
          await disposeManagedClient(entry);
          secureSave(cons.secretKey.CRYPTO_DB_PREFIX, devicePrefix);
          return await createMatrixClientOnce(true);
        }
      }
      throw err;
    }
    throwIfStopped();
    if (cryptoDatabasePrefix !== LEGACY_CRYPTO_DB_PREFIX) {
      // This device has its own store: the legacy shared store is dead weight (fire-and-forget,
      // never awaited — a leaked handle in this tab can keep the delete blocked).
      cryptoDbNames(LEGACY_CRYPTO_DB_PREFIX).forEach((name) => void deleteIndexedDB(name));
    }
    // `setGlobalErrorOnUnknownDevices` was removed in matrix-js-sdk 41: rust crypto never
    // blocks sends on unknown devices, so there is nothing to switch off.
    mxClient.setMaxListeners(20);
    // const filter = new Filter(userId);
    // filter.setDefinition({
    //   room: {
    //     state: {
    //       lazy_load_members: true,
    //       types: [],
    //     },
    //     timeline: {
    //       types: [],
    //     },
    //   },
    //   // Disable unnecessary features
    //   presence: {
    //     types: [], // No presence updates needed
    //   },
    //   account_data: {
    //     types: ['m.cross_signing.master'], // No account data needed
    //   },
    // });
    const prepared = new Promise<void>((resolve, reject) => {
      entry.abortStart = reject;
      entry.syncListener = (state, _prevState, data) => {
        switch (state) {
          case SyncState.Prepared:
            console.info(`[PREPARED] state: user ${userId}`);
            resolve();
            break;
          case SyncState.Error: {
            const syncError = data?.error as (Error & { errcode?: string }) | undefined;
            const errcode = syncError?.errcode;
            const detail = [errcode, syncError?.message].filter(Boolean).join(': ');
            const message = `Data Store could not start${detail ? ` (${detail})` : ''}`;
            reject(errcode === 'M_UNKNOWN_TOKEN' ? new MatrixSessionInvalidError(message) : new Error(message));
            break;
          }
          case SyncState.Stopped:
            console.info('[STOPPED] state');
            // No-op once PREPARED resolved; rejects a start that was stopped midway.
            reject(new Error('Data Store client stopped while starting'));
            break;
          case SyncState.Reconnecting:
            console.info('[RECONNECTING] state');
            break;
          case SyncState.Catchup:
            console.info('[CATCHUP] state');
            break;
          default:
            break;
        }
      };
      mxClient.on(ClientEvent.Sync, entry.syncListener);
    });
    // Avoid an unhandled rejection if startClient() throws before `prepared` is awaited.
    prepared.catch(() => undefined);
    await mxClient.startClient({
      lazyLoadMembers: true,
      // initialSyncLimit: 1,
      includeArchivedRooms: false,
      // pollTimeout: 2 * 60 * 1000, // poll every 2 minutes
      // filter: filter,
    });
    throwIfStopped();
    await prepared;
    entry.abortStart = undefined;
    throwIfStopped();
  } catch (err) {
    // Never leave a half-started client behind: it would keep the stores open.
    await disposeManagedClient(entry);
    throw err;
  }
  return mxClient;
}

