/**
 * Sign-out clears that never wait for a code chunk or the network.
 *
 * The heavy modules (Matrix, KYC, payments, local currency) are loaded on
 * demand, so sign-out cannot import them to clear what they hold. Everything
 * here is synchronous and depends only on small modules that are always in the
 * app shell:
 *
 * - the saved auth secrets (session mnemonic, signing mnemonics, ...),
 * - the saved Matrix tokens (the same keys `utils/matrix` clearLocalStore
 *   resets, plus its `mx_` / `matrix-js-sdk` localStorage sweep),
 * - per-account localStorage caches (deck preferences, local currency),
 * - every in-memory cache a loaded module registered with `onSignOut`.
 *
 * A module that was never loaded holds nothing in memory, so registering at
 * module start is enough: if it ran, its clear is here.
 */
import authConstants from '@constants/auth';
import matrixConstants from '@constants/matrix';
import { secureLoad, secureReset } from '@utils/storage';

type Clear = () => void;

const clears = new Set<Clear>();

/**
 * Register an in-memory clear to run, synchronously, on every sign-out.
 * Call it at module start. Returns a function that removes it again.
 */
export function onSignOut(clear: Clear): () => void {
  clears.add(clear);
  return () => {
    clears.delete(clear);
  };
}

/** Run every registered in-memory clear. One failing clear never stops the others. */
export function runSignOutClears(): void {
  for (const clear of Array.from(clears)) {
    try {
      clear();
    } catch (err) {
      console.warn('Sign-out clear failed (continuing):', err);
    }
  }
}

/** localStorage prefix of the deck preferences (utils/deckPrefs KEY_PREFIX). */
export const DECK_PREFS_KEY_PREFIX = 'yoma_deck_';
/** localStorage prefix of the local-currency cache (utils/localCurrency CACHE_PREFIX). */
export const LOCAL_CURRENCY_KEY_PREFIX = 'yoma_local_currency:';
/** localStorage prefix of the claim form's pending submissions (utils/claimSubmission KEY_PREFIX). */
export const CLAIM_PENDING_KEY_PREFIX = 'jambo_claim_pending:';

/** The Matrix secrets `utils/matrix` clearLocalStore resets (same list, same order). */
export const MATRIX_TOKEN_KEYS: readonly string[] = [
  matrixConstants.secretKey.ACCESS_TOKEN,
  matrixConstants.secretKey.DEVICE_ID,
  matrixConstants.secretKey.USER_ID,
  matrixConstants.secretKey.BASE_URL,
  matrixConstants.secretKey.MNEMONIC_BACKUP,
  matrixConstants.secretKey.ENCRYPTED_MNEMONIC_BACKUP,
  matrixConstants.secretKey.BACKGROUND_TYPE,
  matrixConstants.secretKey.CRYPTO_DB_PREFIX,
];

function removeLocalStorageKeys(match: (key: string) => boolean): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const storage = localStorage;
    const doomed: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && match(key)) doomed.push(key);
    }
    doomed.forEach((key) => storage.removeItem(key));
  } catch {
    // best-effort, as in the modules that own these keys
  }
}

function safely(step: () => void): void {
  try {
    step();
  } catch (err) {
    console.warn('Sign-out clear failed (continuing):', err);
  }
}

/** Every saved auth secret (constants/auth). */
export function clearAuthSecrets(): void {
  Object.values(authConstants.secretKey).forEach((key) => safely(() => secureReset(key)));
}

/** The saved Matrix tokens and the SDK's own localStorage entries. Idempotent. */
export function clearMatrixTokens(): void {
  MATRIX_TOKEN_KEYS.forEach((key) => safely(() => secureReset(key)));
  removeLocalStorageKeys((key) => key.startsWith('mx_') || key.startsWith('matrix-js-sdk'));
}

/** Per-account caches in localStorage (deck preferences of all accounts, local currency, pending claims). */
export function clearAccountCaches(): void {
  removeLocalStorageKeys(
    (key) =>
      key.startsWith(DECK_PREFS_KEY_PREFIX) ||
      key.startsWith(LOCAL_CURRENCY_KEY_PREFIX) ||
      key.startsWith(CLAIM_PENDING_KEY_PREFIX),
  );
}

/** The saved Matrix session, as the server-side logout needs it after the tokens left storage. */
export interface MatrixLogoutSession {
  homeServerUrl?: string;
  accessToken?: string;
  cryptoDbPrefix?: string;
}

/** Read the Matrix session before clearMatrixTokens(), so the server logout can still be sent. */
export function captureMatrixSession(): MatrixLogoutSession {
  const read = (key: string): string | undefined => {
    try {
      return secureLoad(key) || undefined;
    } catch {
      return undefined;
    }
  };
  return {
    homeServerUrl: read(matrixConstants.secretKey.BASE_URL),
    accessToken: read(matrixConstants.secretKey.ACCESS_TOKEN),
    cryptoDbPrefix: read(matrixConstants.secretKey.CRYPTO_DB_PREFIX),
  };
}
