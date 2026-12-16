import { store } from '@store/index';
import { setProjects } from '@store/slices/projectsSlice';
import { listWhitelistedEntities } from 'lib/yomaWorker/client';
import { readCache, writeCache } from '@utils/workerCache';

const CACHE_KEY = 'whitelistedEntities';

/** Fetch the authoritative whitelist from the worker and persist it to cache +
 *  store. Returns the ids, or null if the worker was unreachable. */
async function fetchWhitelistedEntities(): Promise<string[] | null> {
  const res = await listWhitelistedEntities();
  if (!res.ok) return null;
  const ids = res.data.entities ?? [];
  writeCache(CACHE_KEY, ids);
  store.dispatch(setProjects(ids));
  return ids;
}

// One request at a time: the early start below and the screen's own load
// share it instead of asking twice.
let inflight: Promise<string[] | null> | null = null;
function syncWhitelistedEntities(): Promise<string[] | null> {
  if (!inflight) {
    inflight = fetchWhitelistedEntities().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

// Started before the screen mounts; the next load uses it instead of asking
// again. (It may finish before redux-persist rehydrates `projects`; the load
// below then takes the fresh list from the cache it wrote.)
let early: Promise<string[] | null> | null = null;

/** Start the whitelist request now (browser only), before the screen mounts;
 *  loadWhitelistedEntities then uses its answer. */
export function startWhitelistedEntitiesLoad(): void {
  if (typeof window === 'undefined' || early) return;
  early = syncWhitelistedEntities();
}

function takeSync(): Promise<string[] | null> {
  if (early) {
    const p = early;
    early = null;
    return p;
  }
  return syncWhitelistedEntities();
}

/**
 * Loads the entities the app surfaces as "projects" from the jambo worker
 * whitelist. Cache-first: returns the cached list instantly (and refreshes in
 * the background) so the app isn't online-dependent; on a cold load it awaits
 * the worker. The worker is the source of truth — an explicit empty whitelist is
 * respected; the cache is the only offline fallback.
 */
export async function loadWhitelistedEntities(): Promise<string[]> {
  const cached = readCache<string[]>(CACHE_KEY);
  if (cached) {
    store.dispatch(setProjects(cached));
    void takeSync(); // background refresh
    return cached;
  }
  const fresh = await takeSync();
  return fresh ?? [];
}
