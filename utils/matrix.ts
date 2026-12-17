// This module is part of the app shell: it must never import the Matrix SDK at run time (types
// only). Everything that needs the SDK lives in lib/matrix/runtime and is loaded on first use
// through lib/matrix/runtimeLoader; the wrappers below keep the old names and signatures.
import 'lib/matrix/promiseWithResolvers';
import md5 from 'md5';
import { sha256 } from '@noble/hashes/sha2';
import type { MatrixClient } from 'matrix-js-sdk';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';

import { secureReset, secureSave } from './storage';
import cons, { cryptoDbPrefixForDevice, LEGACY_CRYPTO_DB_PREFIX } from '@constants/matrix';
import { secret } from './secrets';
import { clearSecretStorageKeys } from './secretStorageKeys';
import { getLoadedMatrixRuntime, loadMatrixRuntime } from 'lib/matrix/runtimeLoader';
import { cleanUrlString } from '@utils/url';
import { clearSessionLock } from './sessionLock';

const WELL_KNOWN_URI = '/.well-known/matrix/client';

/** Local copy of `utils/timestamp`'s `delay`: that module pulls the chain SDK into the shell. */
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// =================================================================================================
// AUTH
// =================================================================================================
/**
 * Password login on the homeserver; saves the session tokens. Runs in the Matrix runtime chunk
 * (lib/matrix/runtime), loaded on first use.
 */
export const mxLogin = async (
  params: { homeServerUrl: string; username: string; password: string },
  localMatrix = false,
) => (await loadMatrixRuntime()).mxLogin(params, localMatrix);

// =================================================================================================
// STORE
// =================================================================================================
export function updateLocalStore(accessToken: string, deviceId: string, userId: string, baseUrl: string) {
  secureSave(cons.secretKey.ACCESS_TOKEN, accessToken);
  secureSave(cons.secretKey.DEVICE_ID, deviceId);
  secureSave(cons.secretKey.USER_ID, userId);
  secureSave(cons.secretKey.BASE_URL, baseUrl);
  // Every device gets its own rust crypto store (see cryptoDbPrefixForDevice).
  if (deviceId) secureSave(cons.secretKey.CRYPTO_DB_PREFIX, cryptoDbPrefixForDevice(deviceId));
  else secureReset(cons.secretKey.CRYPTO_DB_PREFIX);
}

export function clearLocalStore() {
  secureReset(cons.secretKey.ACCESS_TOKEN);
  secureReset(cons.secretKey.DEVICE_ID);
  secureReset(cons.secretKey.USER_ID);
  secureReset(cons.secretKey.BASE_URL);
  secureReset(cons.secretKey.MNEMONIC_BACKUP);
  secureReset(cons.secretKey.ENCRYPTED_MNEMONIC_BACKUP);
  secureReset(cons.secretKey.BACKGROUND_TYPE);
  secureReset(cons.secretKey.CRYPTO_DB_PREFIX);

  // Sweep any stray matrix-js-sdk localStorage entries
  if (typeof window !== 'undefined' && window.localStorage) {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key) continue;
      if (key.startsWith('mx_') || key.startsWith('matrix-js-sdk')) toRemove.push(key);
    }
    toRemove.forEach((key) => window.localStorage.removeItem(key));
  }
}

/** The two IndexedDB databases the rust crypto store opens for a prefix. */
export function cryptoDbNames(prefix: string): [string, string] {
  return [`${prefix}::matrix-sdk-crypto`, `${prefix}::matrix-sdk-crypto-meta`];
}

/**
 * Best-effort delete of one IndexedDB database. Resolves on success, error or `blocked` — a
 * blocked delete is never awaited: WebKit abandons it once the page goes away, Chromium completes
 * it later (and queues opens of the same name behind it).
 */
export function deleteIndexedDB(name: string): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => {
        console.warn(`IndexedDB delete of "${name}" is blocked by an open connection (another tab?)`);
        resolve();
      };
    } catch {
      resolve();
    }
  });
}

/**
 * Rust crypto store names only: `matrix-js-sdk::matrix-sdk-crypto[-meta]` (legacy) and
 * `matrix-js-sdk-<deviceId>::matrix-sdk-crypto[-meta]`. The SDK names the sync store
 * `matrix-js-sdk:matrix-sync-store` (a single colon): it must never match, or the sweep would
 * delete the sync store `startup()` has just opened.
 */
const RUST_CRYPTO_DB_NAME = /^matrix-js-sdk(-[^:]+)?::matrix-sdk-crypto(-meta)?$/;

/**
 * Fire-and-forget: delete every rust crypto store that does not belong to `currentPrefix`
 * (stores of earlier devices, or the legacy shared store once a per-device one is in use).
 * Never touches the current prefix's databases. Needs `indexedDB.databases()`.
 */
export function sweepStaleCryptoDatabases(currentPrefix: string) {
  if (typeof indexedDB === 'undefined') return;
  const anyIndexedDB = indexedDB as any;
  if (typeof anyIndexedDB.databases !== 'function') return;
  const keep = new Set<string>(cryptoDbNames(currentPrefix));
  Promise.resolve()
    .then(() => anyIndexedDB.databases() as Promise<Array<{ name?: string }>>)
    .then((dbs) => {
      for (const db of dbs ?? []) {
        const name = db?.name;
        if (name && RUST_CRYPTO_DB_NAME.test(name) && !keep.has(name)) {
          console.info(`Deleting stale Data Store crypto database "${name}"`);
          void deleteIndexedDB(name);
        }
      }
    })
    .catch((err) => console.warn('Stale crypto database sweep failed:', err));
}

async function deleteMatrixIndexedDBs(extraCryptoPrefixes: Array<string | undefined> = []) {
  if (typeof indexedDB === 'undefined') return;

  // Known names for browsers without indexedDB.databases(): the sync store (the SDK prefixes its
  // name with `matrix-js-sdk:`), the legacy shared crypto store and the per-device crypto store(s).
  const names = new Set<string>([
    'matrix-js-sdk:matrix-sync-store',
    'matrix-sync-store',
    ...cryptoDbNames(LEGACY_CRYPTO_DB_PREFIX),
  ]);
  for (const prefix of [secret.cryptoDbPrefix, ...extraCryptoPrefixes]) {
    if (prefix) cryptoDbNames(prefix).forEach((name) => names.add(name));
  }

  // Enumerate all databases when the browser supports it (Chrome/Edge/Safari 15+).
  try {
    const anyIndexedDB = indexedDB as any;
    if (typeof anyIndexedDB.databases === 'function') {
      const dbs: Array<{ name?: string }> = await anyIndexedDB.databases();
      for (const db of dbs) {
        if (db?.name && (db.name.startsWith('matrix-') || db.name.startsWith('matrix-js-sdk'))) {
          names.add(db.name);
        }
      }
    }
  } catch {
    // best-effort — fall back to the known names
  }

  await Promise.all(Array.from(names).map((name) => deleteIndexedDB(name)));
}

// =================================================================================================
// CLIENT
// =================================================================================================
/** The Matrix access token was rejected (M_UNKNOWN_TOKEN): the device was signed out server-side. */
export class MatrixSessionInvalidError extends Error {
  errcode = 'M_UNKNOWN_TOKEN';
  constructor(message: string) {
    super(message);
    this.name = 'MatrixSessionInvalidError';
    // Keep `instanceof` working when the class is down-levelled to ES5.
    Object.setPrototypeOf(this, MatrixSessionInvalidError.prototype);
  }
}

export function isMatrixSessionInvalidError(err: unknown): err is MatrixSessionInvalidError {
  return (
    err instanceof MatrixSessionInvalidError || (err as { name?: string } | null)?.name === 'MatrixSessionInvalidError'
  );
}

/**
 * The rust crypto store on disk is bound to a different (user, device) than the client:
 * "the account in the store doesn't match the account in the constructor".
 */
export function isCryptoStoreMismatchError(err: unknown): boolean {
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' && /account in the store doesn.t match/i.test(message);
}

/**
 * Stop a client created by `createMatrixClient` and close its stores (no server call). A client
 * can only exist once the Matrix runtime chunk is loaded, so this never waits for a chunk.
 */
export async function stopMatrixClient(client: MatrixClient) {
  const runtime = getLoadedMatrixRuntime();
  if (runtime) {
    await runtime.stopMatrixClient(client);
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
  // No runtime loaded = no client was ever created in this tab.
  await getLoadedMatrixRuntime()?.stopAllMatrixClients();
}

/**
 * Create the Data Store client for the saved session, start it and wait for the first sync
 * (PREPARED). Loads the Matrix runtime chunk (SDK + crypto) on first use.
 */
export async function createMatrixClient(): Promise<MatrixClient> {
  return (await loadMatrixRuntime()).createMatrixClient();
}

/** Race a promise against a timeout. Resolves with `fallback` if timeout fires first. */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, ms);
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/**
 * Wipe this browser's Data Store session without any server call: stop every client this tab
 * created, drop secret-storage keys, delete the Matrix IndexedDB databases (bounded wait) and
 * clear the saved tokens. Run before every fresh Matrix login so it never opens leftovers.
 */
export async function resetLocalMatrixSession() {
  const cryptoDbPrefix = secret.cryptoDbPrefix;
  await stopAllMatrixClients();
  clearSecretStorageKeys();
  await withTimeout(deleteMatrixIndexedDBs([cryptoDbPrefix]), 3000, undefined);
  clearLocalStore();
}

/** POST /_matrix/client/v3/logout with the session's token (what `MatrixClient.logout()` sends). */
async function revokeMatrixAccessToken(homeServerUrl: string, accessToken: string): Promise<void> {
  const res = await fetch(cleanUrlString(`${homeServerUrl}/_matrix/client/v3/logout`), {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Matrix logout failed: HTTP ${res.status}`);
}

export async function logoutMatrixClient({
  mxClient,
  baseUrl,
  session,
}: {
  mxClient?: MatrixClient;
  baseUrl?: string;
  /** The session the caller captured before it cleared the saved tokens itself (sign-out). */
  session?: { homeServerUrl?: string; accessToken?: string; cryptoDbPrefix?: string };
}) {
  // Capture the session first: the local store is cleared before any slow step below.
  const homeServerUrl = session?.homeServerUrl ?? secret.baseUrl ?? baseUrl;
  const accessToken = session?.accessToken ?? secret.accessToken;
  const cryptoDatabasePrefix: string = session?.cryptoDbPrefix ?? secret.cryptoDbPrefix ?? LEGACY_CRYPTO_DB_PREFIX;

  // Stop every client (running or failed) so nothing in this tab holds the stores open.
  if (mxClient) await stopMatrixClient(mxClient);
  await stopAllMatrixClients();

  // Drop all in-memory secret-storage material (derived keys + security phrase).
  clearSecretStorageKeys();

  // Clear the tokens now, so they never survive the auth provider's safety timeout.
  clearLocalStore();
  // Release the cross-tab lock and tell any other tab still running the client to stop.
  clearSessionLock();

  // Server-side logout — network call, can hang if the homeserver is slow. The same request the
  // SDK's `logout()` sends (POST /logout, no body), made directly so sign-out never needs the
  // Matrix runtime chunk.
  if (homeServerUrl && accessToken) {
    await withTimeout(
      revokeMatrixAccessToken(homeServerUrl, accessToken).catch((err) => console.warn('Matrix logout error:', err)),
      4000,
      undefined,
    );
  }

  // Local store deletion — IndexedDB deletes stall while another tab holds a database open.
  // Covers what the SDK's `clearStores({ cryptoDatabasePrefix })` deleted for a bare client (the
  // two rust crypto databases of the prefix; a bare client has no sync store) and the rest.
  await withTimeout(deleteMatrixIndexedDBs([cryptoDatabasePrefix]), 3000, undefined);
}

// =================================================================================================
// CROSS SIGNING
// =================================================================================================
/**
 * Check if the user has cross-signing account data.
 * @param {MatrixClient} mxClient - The matrix client to check.
 * @returns {boolean} True if the user has cross-signing account data, otherwise false.
 */
export function hasCrossSigningAccountData(mxClient: MatrixClient): boolean {
  const masterKeyData = mxClient.getAccountData('m.cross_signing.master');
  return !!masterKeyData;
}

/**
 * Setup cross signing and secret storage for the current user
 * @param {MatrixClient} mxClient - The matrix client to setup cross signing for
 * @param {string} securityPhrase - the security phrase to use for secret storage
 * @param {string} password - the password for the matrix account
 * @param {boolean} forceReset - if to force reset the cross signing keys (NB, only do if you know what you are doing!!!)
 * @param {boolean} skipBootstrapSS - if to skip bootstrapping secret storage
 * @returns {boolean} True if the cross signing was setup successfully, otherwise false.
 */
export async function setupCrossSigning(
  mxClient: MatrixClient,
  {
    securityPhrase,
    password,
    forceReset = false,
    skipBootstrapSecureStorage = false,
  }: { securityPhrase: string; password: string; forceReset?: boolean; skipBootstrapSecureStorage?: boolean },
): Promise<boolean> {
  if (forceReset) {
    clearSecretStorageKeys();
  }

  const mxCrypto = mxClient.getCrypto() as CryptoApi;
  if (!mxCrypto) {
    throw new Error('Failed to setup matrix cross signing - failed to get matrix crypto api');
  }
  if (!skipBootstrapSecureStorage) {
    const recoveryKey = await mxCrypto.createRecoveryKeyFromPassphrase(securityPhrase);
    // Note: do not clearSecretStorageKeys() here — callers may have primed the cache
    // with the existing default key derived from `securityPhrase` so the SDK's
    // `getSecretStorageKey` callback can return it during bootstrap. The forceReset
    // branch above already clears when starting fresh.
    await mxCrypto.bootstrapSecretStorage({
      createSecretStorageKey: async () => recoveryKey!,
      setupNewSecretStorage: forceReset,
    });
  }
  const userId = mxClient.getUserId()!;
  await mxCrypto.bootstrapCrossSigning({
    authUploadDeviceSigningKeys: async function (makeRequest) {
      await makeRequest(getAuthId({ userId, password }));
    },
    setupNewCrossSigning: forceReset,
  });
  await mxCrypto.resetKeyBackup();

  await delay(300);

  return !!mxClient.getAccountData('m.cross_signing.master');
}

// =================================================================================================
// GENERAL
// =================================================================================================
/**
 * Generates a username from an address, used for matrix login, generated an account did
 * @param {string} address - the address to generate the username from
 * @returns {string} username
 */
export function generateUsernameFromAddress(address: string): string {
  if (!address) {
    throw new Error('Address is required to generate matrix username');
  }
  return 'did-ixo-' + address;
}

/**
 * Generates a password from a mnemonic, used for matrix login, generated using the first 24 bytes of the base64 encoded md5 hash of the mnemonic
 * @param {string} mnemonic - the mnemonic to generate the password from
 * @returns {string} password
 */
export function generatePasswordFromMnemonic(mnemonic: string): string {
  const base64 = Buffer.from(md5(mnemonic.replace(/ /g, ''))).toString('base64');
  return base64.slice(0, 24);
}

/**
 * Generates a recovery phrase from a mnemonic, used for matrix recovery, generated using the first 32 bytes of the base64 encoded sha256 hash of the mnemonic
 * @param {string} mnemonic - the mnemonic to generate the recovery phrase from
 * @returns {string} recoveryPhrase
 */
export function generateRecoveryPhraseFromMnemonic(mnemonic: string): string {
  const hash = sha256(new TextEncoder().encode(mnemonic.replace(/ /g, '')));
  const base64 = Buffer.from(hash).toString('base64');
  return base64.slice(0, 32);
}

/**
 * Extracts the home server URL from a user ID.
 * @param {string} userId - The user ID to extract the homeserver URL from.
 * @returns {string} The homeserver URL.
 */
export function extractHomeServerUrlFromUserId(userId: string): string {
  const parts = userId.split(':');
  if (parts.length < 2) {
    throw new Error('Invalid userId');
  }
  return parts.slice(1).join(':');
}

/**
 * Generates a recovery phrase from a mnemonic, used for matrix recovery, generated using the first 32 bytes of the base64 encoded sha256 hash of the mnemonic
 * @param {string} mnemonic - the mnemonic to generate the recovery phrase from
 * @returns {string} passphrase
 */
export function generatePassphraseFromMnemonic(mnemonic: string): string {
  const hash = sha256(new TextEncoder().encode(mnemonic.replace(/ /g, '')));
  const base64 = Buffer.from(hash).toString('base64');
  return base64.slice(0, 32);
}

/**
 * Cleans a home server URL by removing protocol and trailing slashes
 * @param {string} homeServer - the homeserver URL to clean
 * @returns {string} cleaned homeserver URL
 */
export function cleanMatrixHomeServerUrl(homeServer: string): string {
  return homeServer
    .replace(/^(https?:\/\/)/, '')
    .replace(/^matrix\./, '')
    .replace(/\/$/, '');
}

/**
 * Generates a room name from an account address, used for matrix user room where user can manage their own data
 * @param {string} address - the address of the user
 * @param {string} postpend - the postpend of the room name (for testing)
 * @returns {string} roomName
 */
export function generateUserRoomNameFromAddress(address: string, postpend = ''): string {
  return 'did-ixo-' + address + postpend;
}

/**
 * Generates a room alias from an account address, used for matrix user room where user can manage their own data
 * @param {string} address - the address of the user
 * @param {string} postpend - the postpend of the room alias (for testing)
 * @returns {string} roomAlias
 */
export function generateUserRoomAliasFromAddress(address: string, homeServerUrl: string): string {
  return '#' + generateUserRoomNameFromAddress(address) + ':' + cleanMatrixHomeServerUrl(homeServerUrl);
}

/**
 * Get the base URL for a given servername.
 * @param servername The servername to get the base URL for.
 * @returns The base URL for the servername.
 */
export async function getBaseUrl(servername: string): Promise<string> {
  let protocol = 'https://';
  if (/^https?:\/\//.test(servername)) {
    protocol = '';
  }
  const serverDiscoveryUrl = `${protocol}${servername}${WELL_KNOWN_URI}`;
  try {
    const response = await fetch(cleanUrlString(serverDiscoveryUrl), { method: 'GET' });
    const result = await response.json();
    const baseUrl = result?.['m.homeserver']?.base_url;
    if (baseUrl === undefined) {
      throw new Error();
    }
    return baseUrl;
  } catch (e) {
    return `${protocol}${servername}`;
  }
}

/**
 * Normalize a username by removing leading '@' and trimming whitespace.
 * @param {string} rawUsername - The raw username to normalize.
 * @returns {string} The normalized username.
 */
export function normalizeUsername(rawUsername: string): string {
  const noLeadingAt = rawUsername.indexOf('@') === 0 ? rawUsername.substring(1) : rawUsername;
  return noLeadingAt.trim();
}

/**
 * Generates the authentication identifier for matrix login
 * @param {string} password - the password for the matrix account
 * @returns {object} authId - the authentication identifier
 */
export function getAuthId({ userId, password }: { userId: string; password: string }): {
  type: string;
  password: string;
  identifier: { type: string; user: string };
} {
  return {
    type: 'm.login.password',
    password,
    identifier: {
      type: 'm.id.user',
      user: userId,
    },
  };
}

// =================================================================================================
// OPENID TOKEN
// =================================================================================================
let openIdCache: { token: string; expiresAt: number } | null = null;

/**
 * Fetches a Matrix OpenID token for the current user, caching it until
 * 10 seconds before expiry to avoid using a token that's about to expire.
 * @returns {Promise<string>} The OpenID access token
 */
export async function getMatrixOpenIdToken(): Promise<string> {
  if (openIdCache && Date.now() < openIdCache.expiresAt) {
    return openIdCache.token;
  }
  const baseUrl = secret.baseUrl;
  const accessToken = secret.accessToken;
  const userId = secret.userId;
  if (!baseUrl || !accessToken || !userId) {
    throw new Error('Matrix credentials not available');
  }
  const url = cleanUrlString(`${baseUrl}/_matrix/client/v3/user/${encodeURIComponent(userId)}/openid/request_token`);
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error(`Failed to fetch OpenID token: ${res.statusText}`);
  const data = await res.json();
  openIdCache = {
    token: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000 - 10_000,
  };
  return openIdCache.token;
}

export function invalidateMatrixOpenIdToken(): void {
  openIdCache = null;
}

function isUnauthorizedBotError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; errcode?: string; message?: string };
  if (e.name !== 'MatrixBotError') return false;
  const code = e.errcode?.toUpperCase();
  if (code === 'M_UNAUTHORIZED' || code === 'M_UNKNOWN_TOKEN') return true;
  return typeof e.message === 'string' && /unauthori[sz]ed/i.test(e.message);
}

/**
 * Calls a bot SDK method with the current Matrix OpenID token. If the call
 * fails with an Unauthorized error, invalidates the cached token, fetches a
 * fresh one, and retries exactly once. All other errors propagate immediately.
 */
export async function withMatrixOpenIdRetry<T>(call: (openIdToken: string) => Promise<T>): Promise<T> {
  const token = await getMatrixOpenIdToken();
  try {
    return await call(token);
  } catch (err) {
    if (!isUnauthorizedBotError(err)) throw err;
    invalidateMatrixOpenIdToken();
    const fresh = await getMatrixOpenIdToken();
    return await call(fresh);
  }
}

/**
 * Same as withMatrixOpenIdRetry but for raw fetch() calls against bot endpoints
 * that don't go through the SDK. Retries once if the response status is 401.
 */
export async function fetchWithMatrixOpenIdRetry(call: (openIdToken: string) => Promise<Response>): Promise<Response> {
  const token = await getMatrixOpenIdToken();
  const res = await call(token);
  if (res.status !== 401) return res;
  invalidateMatrixOpenIdToken();
  const fresh = await getMatrixOpenIdToken();
  return await call(fresh);
}
