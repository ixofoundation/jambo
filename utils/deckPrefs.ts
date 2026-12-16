/**
 * Deck preferences — which opportunity cards the user saved for later or
 * passed on, plus the one-time tutorial flag.
 *
 * Storage model (Matrix-first, local fallback):
 * - In-memory state + a per-account localStorage mirror keep every read and
 *   write synchronous, so the deck stays instant and still works when Matrix
 *   is unavailable (dev bypass, outages).
 * - Matrix global account data (`in.ixo.yoma.preferences`) is the source of
 *   truth whenever a session exists: hydration replaces the local mirror with
 *   whatever Matrix holds, and every local mutation is written back
 *   (debounced). The payload nests everything under a `v1` key so a future
 *   client can introduce `v2` alongside it; unknown sibling keys are preserved
 *   on write so an older client never clobbers a newer one.
 * - Applying/claiming stays the real on-chain flow — these are taste signals.
 */

import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';

import cons from '@constants/matrix';
import { CLIENT_EVENT_ACCOUNT_DATA } from 'lib/matrix/sdkConstants';
import { cleanUrlString } from '@utils/url';
import { onSignOut } from 'lib/session/signOutClear';

const KEY_PREFIX = 'yoma_deck_';
const SKIPPED_BASE = `${KEY_PREFIX}skipped`;
const SAVED_BASE = `${KEY_PREFIX}saved`;
const TUTORIAL_BASE = `${KEY_PREFIX}tutorial_done`;
/** Choices not yet written to Matrix, in order (survives a closed page; cleared with the prefix). */
const PENDING_BASE = `${KEY_PREFIX}pending`;
/** Pre-namespacing key names (pre-Matrix builds) — migrated once, then removed. */
const LEGACY_KEYS: Array<[legacy: string, base: string]> = [
  ['yoma_deck_skipped', SKIPPED_BASE],
  ['yoma_deck_saved', SAVED_BASE],
  ['yoma_deck_tutorial_done', TUTORIAL_BASE],
];
const PERSIST_DEBOUNCE_MS = 800;

export interface DeckPrefs {
  saved: string[];
  skipped: string[];
  tutorialDone: boolean;
}

interface DeckAccountDataV1 {
  deck: DeckPrefs;
  updatedAt: number;
}

const EMPTY: DeckPrefs = { saved: [], skipped: [], tutorialDone: false };

/** One local choice, replayed on top of the server value until Matrix has it. */
type PendingOp = { op: 'save' | 'skip' | 'restore'; id: string } | { op: 'restoreAllSkipped' } | { op: 'tutorial' };

let address: string | null = null;
let loaded = false;
let prefs: DeckPrefs = EMPTY;
/** Local mutations not yet written to Matrix (or Matrix has no value yet: seed it). */
let dirty = false;
/** The choices behind `dirty`, saved per account so a page closed before the write keeps them. */
let pending: PendingOp[] = [];
/** The newest server value seen this session (early read or hydration) and its `updatedAt`. */
let lastServer: DeckPrefs | null = null;
let lastServerUpdatedAt = 0;

let mxClient: MatrixClient | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let flushOnHideBound = false;
/** True once a Matrix hydration attempt has settled (applied, seeded, or failed). */
let hydrated = false;
/** True once the early account-data read (see `prefetchDeckPrefs`) applied a server value. */
let earlyApplied = false;
/** Bumped by every account switch or wipe; an early read started before it is dropped. */
let generation = 0;

const listeners = new Set<() => void>();

const storageKey = (base: string) => (address ? `${base}:${address}` : base);

function readList(key: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writeList(key: string, ids: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // storage full/blocked — deck prefs are best-effort
  }
}

function readFlag(key: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string, done: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (done) window.localStorage.setItem(key, '1');
    else window.localStorage.removeItem(key);
  } catch {
    // best-effort
  }
}

function notify(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // one bad subscriber must not break the rest
    }
  });
}

function isPendingOp(x: unknown): x is PendingOp {
  if (!x || typeof x !== 'object') return false;
  const o = x as { op?: unknown; id?: unknown };
  if (o.op === 'restoreAllSkipped' || o.op === 'tutorial') return true;
  return (o.op === 'save' || o.op === 'skip' || o.op === 'restore') && typeof o.id === 'string';
}

function readPending(): PendingOp[] {
  if (typeof window === 'undefined' || !address) return [];
  try {
    const raw = window.localStorage.getItem(storageKey(PENDING_BASE));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(isPendingOp) : [];
  } catch {
    return [];
  }
}

function writePending(): void {
  if (typeof window === 'undefined' || !address) return;
  try {
    if (pending.length) window.localStorage.setItem(storageKey(PENDING_BASE), JSON.stringify(pending));
    else window.localStorage.removeItem(storageKey(PENDING_BASE));
  } catch {
    // best-effort
  }
}

function applyOp(p: DeckPrefs, o: PendingOp): DeckPrefs {
  switch (o.op) {
    case 'save':
      return { ...p, saved: Array.from(new Set([...p.saved, o.id])) };
    case 'skip':
      return { ...p, skipped: Array.from(new Set([...p.skipped, o.id])) };
    case 'restore':
      return { ...p, saved: p.saved.filter((x) => x !== o.id), skipped: p.skipped.filter((x) => x !== o.id) };
    case 'restoreAllSkipped':
      return { ...p, skipped: [] };
    case 'tutorial':
      return { ...p, tutorialDone: true };
  }
}

/**
 * The server value with this device's unwritten choices replayed on top, in order (so an undo
 * stays undone); a card both saved and passed stays saved, as before.
 */
function withPendingOn(remote: DeckPrefs): DeckPrefs {
  const next = pending.reduce(applyOp, remote);
  const savedSet = new Set(next.saved);
  return { ...next, skipped: next.skipped.filter((x) => !savedSet.has(x)) };
}

function loadFromStorage(): void {
  prefs = {
    saved: readList(storageKey(SAVED_BASE)),
    skipped: readList(storageKey(SKIPPED_BASE)),
    tutorialDone: readFlag(storageKey(TUTORIAL_BASE)),
  };
  pending = readPending();
  dirty = pending.length > 0;
  loaded = true;
}

function mirrorToStorage(): void {
  writeList(storageKey(SAVED_BASE), prefs.saved);
  writeList(storageKey(SKIPPED_BASE), prefs.skipped);
  writeFlag(storageKey(TUTORIAL_BASE), prefs.tutorialDone);
}

function ensureLoaded(): void {
  if (!loaded) loadFromStorage();
}

/**
 * Bind deck prefs to the logged-in account. Keys are namespaced per address so
 * a shared browser never leaks one user's deck into another's; legacy
 * un-namespaced keys migrate once into the activating account. Idempotent.
 */
export function activateDeckPrefs(nextAddress: string | null | undefined): void {
  const normalized = nextAddress || null;
  if (loaded && normalized === address) return;
  address = normalized;
  if (typeof window !== 'undefined' && address) {
    try {
      LEGACY_KEYS.forEach(([legacy, base]) => {
        const value = window.localStorage.getItem(legacy);
        if (value === null || legacy === storageKey(base)) return;
        if (window.localStorage.getItem(storageKey(base)) === null) {
          window.localStorage.setItem(storageKey(base), value);
        }
        window.localStorage.removeItem(legacy);
      });
    } catch {
      // best-effort
    }
  }
  generation += 1;
  lastServer = null;
  lastServerUpdatedAt = 0;
  loadFromStorage();
  notify();
}

/** Subscribe to any change: local mutation, Matrix hydration, cross-device update. */
export function subscribeDeckPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const getSaved = (): string[] => {
  ensureLoaded();
  return prefs.saved;
};

export const getSkipped = (): string[] => {
  ensureLoaded();
  return prefs.skipped;
};

export const isDeckTutorialDone = (): boolean => {
  ensureLoaded();
  return prefs.tutorialDone;
};

/**
 * Whether the deck can show the saved state: Matrix hydration has settled this session
 * (regardless of outcome), or the early account-data read applied the server's value.
 */
export const isDeckPrefsHydrated = (): boolean => hydrated || earlyApplied;

/**
 * Whether Matrix hydration itself has settled (the Data Store is up or has failed). The early
 * read opens the deck (`isDeckPrefsHydrated`) but does not count here, so a Data Store that then
 * fails is still reported (useVaultGate `failed`).
 */
export const isDeckPrefsMatrixHydrated = (): boolean => hydrated;

function commit(op: PendingOp): void {
  prefs = applyOp(prefs, op);
  pending = [...pending, op];
  writePending();
  mirrorToStorage();
  schedulePersist();
  notify();
}

export function skipCard(id: string): string[] {
  ensureLoaded();
  commit({ op: 'skip', id });
  return prefs.skipped;
}

export function saveCard(id: string): string[] {
  ensureLoaded();
  commit({ op: 'save', id });
  return prefs.saved;
}

/** Bring a card back into the deck from either stack. */
export function restoreCard(id: string): { saved: string[]; skipped: string[] } {
  ensureLoaded();
  commit({ op: 'restore', id });
  return { saved: prefs.saved, skipped: prefs.skipped };
}

export function restoreAllSkipped(): string[] {
  ensureLoaded();
  commit({ op: 'restoreAllSkipped' });
  return prefs.skipped;
}

export function setDeckTutorialDone(): void {
  ensureLoaded();
  if (prefs.tutorialDone) return;
  commit({ op: 'tutorial' });
}

// ---------------------------------------------------------------------------
// Matrix account data
// ---------------------------------------------------------------------------

function sanitizeRemote(raw: unknown): DeckPrefs | null {
  if (!raw || typeof raw !== 'object') return null;
  const deck = (raw as { deck?: unknown }).deck;
  if (!deck || typeof deck !== 'object') return null;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const d = deck as Record<string, unknown>;
  return { saved: list(d.saved), skipped: list(d.skipped), tutorialDone: d.tutorialDone === true };
}

const samePrefs = (a: DeckPrefs, b: DeckPrefs): boolean => JSON.stringify(a) === JSON.stringify(b);

function remoteUpdatedAt(raw: unknown): number {
  const t = raw && typeof raw === 'object' ? (raw as { updatedAt?: unknown }).updatedAt : undefined;
  return typeof t === 'number' && Number.isFinite(t) ? t : 0;
}

function applyRemote(remote: DeckPrefs): void {
  if (samePrefs(prefs, remote)) return;
  prefs = remote;
  mirrorToStorage();
  notify();
}

function schedulePersist(): void {
  dirty = true;
  if (!mxClient || typeof window === 'undefined') return;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    void flushDeckPrefs();
  }, PERSIST_DEBOUNCE_MS);
}

/** Write pending local changes to Matrix account data now (best-effort). */
export async function flushDeckPrefs(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const client = mxClient;
  if (!client || !dirty) return;
  dirty = false;
  // The choices this write carries; later ones stay pending for the next write.
  const written = pending.length;
  const startedAt = generation;
  try {
    // Spread the existing content so sibling keys survive — a future client's
    // `v2` must never be dropped by this client's v1 write.
    const existing = client.getAccountData(cons.IN_IXO_YOMA_PREFERENCES)?.getContent() ?? {};
    const v1: DeckAccountDataV1 = {
      deck: { saved: prefs.saved, skipped: prefs.skipped, tutorialDone: prefs.tutorialDone },
      updatedAt: Date.now(),
    };
    await client.setAccountData(cons.IN_IXO_YOMA_PREFERENCES, { ...existing, v1 });
    if (generation === startedAt) {
      pending = pending.slice(written);
      writePending();
      lastServer = v1.deck;
      lastServerUpdatedAt = Math.max(lastServerUpdatedAt, v1.updatedAt);
    }
  } catch (err) {
    dirty = true; // retried on the next mutation or flush
    console.warn('Deck prefs Matrix persist failed:', err);
  }
}

/** Live cross-device updates from the sync loop (also echoes our own writes). */
const onAccountData = (event: MatrixEvent): void => {
  if (event.getType() !== cons.IN_IXO_YOMA_PREFERENCES) return;
  // A pending local write is about to replace the server value anyway.
  if (dirty) return;
  const remote = sanitizeRemote((event.getContent() as { v1?: unknown })?.v1);
  if (remote) applyRemote(remote);
};

/**
 * Attach the Matrix session once the sync client is PREPARED. Precedence:
 * - Matrix has a value → it wins over the local mirror (unless the user made
 *   fresh, still-unpersisted choices this session, which are unioned in rather
 *   than reverted, then written back).
 * - Matrix has no value yet → seed it from local state (one-time migration).
 * Safe to call again after a client retry.
 */
export async function hydrateDeckPrefsFromMatrix(client: MatrixClient): Promise<void> {
  ensureLoaded();
  try {
    if (mxClient && mxClient !== client) mxClient.removeListener(CLIENT_EVENT_ACCOUNT_DATA, onAccountData);
    if (mxClient !== client) {
      mxClient = client;
      client.on(CLIENT_EVENT_ACCOUNT_DATA, onAccountData);
    }
    if (!flushOnHideBound && typeof window !== 'undefined') {
      flushOnHideBound = true;
      window.addEventListener('pagehide', () => {
        void flushDeckPrefs();
      });
    }

    const content = client.getAccountData(cons.IN_IXO_YOMA_PREFERENCES)?.getContent() as { v1?: unknown } | undefined;
    let remote = sanitizeRemote(content?.v1);
    const updatedAt = remoteUpdatedAt(content?.v1);
    // The client resolves on its first PREPARED, which may come from its saved sync: a value
    // older than the one the early read already showed waits for the live sync instead.
    if (lastServer && (!remote || updatedAt < lastServerUpdatedAt)) remote = lastServer;
    else if (remote) {
      lastServer = remote;
      lastServerUpdatedAt = Math.max(lastServerUpdatedAt, updatedAt);
    }

    if (!remote) {
      dirty = true;
      await flushDeckPrefs();
      return;
    }

    if (dirty) {
      prefs = withPendingOn(remote);
      mirrorToStorage();
      notify();
      await flushDeckPrefs();
      return;
    }

    applyRemote(remote);
  } finally {
    // Settle regardless of outcome so screens holding for hydration release.
    hydrated = true;
    notify();
  }
}

const EARLY_READ_TIMEOUT_MS = 5000;

/**
 * Early, read-only path for a returning session: read `in.ixo.yoma.preferences` with one plain
 * `GET /user/{userId}/account_data/{type}` using the saved Matrix tokens, so the deck does not wait
 * for the Data Store (SDK, crypto wasm, IndexedDB, first sync) to show the saved state.
 *
 * - Read only: never writes to Matrix (no client is attached here; writes keep waiting for
 *   `hydrateDeckPrefsFromMatrix`, which stays the source of truth and attaches live updates).
 * - Same precedence as hydration: the server value wins over the local mirror, except that fresh
 *   unsaved local choices (`dirty`) are unioned in, not reverted; they stay dirty so hydration
 *   writes them back.
 * - Nothing changes (today's path: wait for the Data Store) on 404 (no value yet: hydration seeds
 *   it), any error, an answer slower than 5 s, a value that is not a valid `v1`, an account
 *   switch or sign-out meanwhile, a saved session of another account, or when hydration already
 *   settled.
 * Resolves true when it applied the server's value.
 */
export async function prefetchDeckPrefs(opts: {
  baseUrl: string | null | undefined;
  accessToken: string | null | undefined;
  /** The Matrix user of the saved tokens. */
  userId: string | null | undefined;
  /** The Matrix user of the signed-in account: must match `userId`. */
  expectedUserId: string | null | undefined;
  /** The account the deck prefs are active for: must still be active when the answer arrives. */
  forAddress: string | null | undefined;
}): Promise<boolean> {
  const { baseUrl, accessToken, userId, expectedUserId, forAddress } = opts;
  if (typeof window === 'undefined' || typeof fetch !== 'function') return false;
  if (!baseUrl || !accessToken || !userId || !forAddress) return false;
  const norm = (id: string | null | undefined) => (id ?? '').trim().toLowerCase();
  if (norm(userId) !== norm(expectedUserId)) return false;
  if (hydrated || earlyApplied) return false;
  ensureLoaded();
  if (address !== forAddress) return false;
  const startedAt = generation;

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller?.abort();
  }, EARLY_READ_TIMEOUT_MS);
  let content: unknown;
  try {
    const url = cleanUrlString(
      `${baseUrl}/_matrix/client/v3/user/${encodeURIComponent(userId)}/account_data/${encodeURIComponent(
        cons.IN_IXO_YOMA_PREFERENCES,
      )}`,
    );
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller?.signal,
    });
    if (!res.ok) return false; // 404: no value yet; 401/403/5xx: let the Data Store handle it
    content = await res.json();
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) return false;
  // Signed out, switched account, or hydration got there first: drop the answer.
  if (generation !== startedAt || address !== forAddress || hydrated || earlyApplied) return false;

  const remote = sanitizeRemote((content as { v1?: unknown } | null)?.v1);
  if (!remote) return false;
  lastServer = remote;
  lastServerUpdatedAt = Math.max(lastServerUpdatedAt, remoteUpdatedAt((content as { v1?: unknown } | null)?.v1));

  if (dirty) {
    // This device's unwritten choices (also from an earlier visit) on top of the server value.
    prefs = withPendingOn(remote);
    mirrorToStorage();
  } else if (!samePrefs(prefs, remote)) {
    prefs = remote;
    mirrorToStorage();
  }
  earlyApplied = true;
  notify();
  return true;
}

/**
 * Logout wipe: remove every deck key (all accounts + legacy) so the next login
 * on this browser can never see the previous user's deck — even if their
 * Matrix session fails — and detach from the Matrix client.
 */
export function clearDeckPrefsStorage(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  dirty = false;
  pending = [];
  lastServer = null;
  lastServerUpdatedAt = 0;
  if (mxClient) {
    mxClient.removeListener(CLIENT_EVENT_ACCOUNT_DATA, onAccountData);
    mxClient = null;
  }
  if (typeof window !== 'undefined') {
    try {
      const doomed: string[] = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith(KEY_PREFIX)) doomed.push(key);
      }
      doomed.forEach((key) => window.localStorage.removeItem(key));
    } catch {
      // best-effort
    }
  }
  address = null;
  prefs = EMPTY;
  loaded = false;
  hydrated = false;
  earlyApplied = false;
  generation += 1;
  notify();
}

// Cleared synchronously on every sign-out (providers/auth -> lib/session/signOutClear).
onSignOut(clearDeckPrefsStorage);
