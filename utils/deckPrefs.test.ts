import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Node test env: a minimal window with localStorage (deck prefs mirror to it).
class MemoryStorage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(i: number) {
    return Array.from(this.map.keys())[i] ?? null;
  }
  getItem(k: string) {
    return this.map.has(k) ? (this.map.get(k) as string) : null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

const ADDRESS = 'ixo1alice';
const USER = '@did-ixo-ixo1alice:ixo.test';
const BASE = 'https://mx.ixo.test';
const TYPE = 'in.ixo.yoma.preferences';

type DeckModule = typeof import('./deckPrefs');
let deck: DeckModule;
let fetchMock: ReturnType<typeof vi.fn>;

const json = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response);
const remoteBody = (v1: unknown) => ({ v1 });
const opts = (over: Partial<Parameters<DeckModule['prefetchDeckPrefs']>[0]> = {}) => ({
  baseUrl: BASE,
  accessToken: 'tok',
  userId: USER,
  expectedUserId: USER,
  forAddress: ADDRESS,
  ...over,
});

/** A fake Matrix client for the hydration path (records writes). */
function fakeClient(content: unknown) {
  const writes: unknown[] = [];
  return {
    writes,
    on: vi.fn(),
    removeListener: vi.fn(),
    getAccountData: (type: string) => (type === TYPE && content ? { getContent: () => content } : undefined),
    setAccountData: vi.fn(async (_t: string, c: unknown) => {
      writes.push(c);
    }),
  };
}

beforeEach(async () => {
  vi.resetModules();
  (globalThis as any).window = { localStorage: new MemoryStorage(), addEventListener: () => {} };
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  deck = await import('./deckPrefs');
  deck.activateDeckPrefs(ADDRESS);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (globalThis as any).window;
});

describe('prefetchDeckPrefs (early, read-only account-data read)', () => {
  it('server value wins over the local mirror when nothing is unsaved', async () => {
    window.localStorage.setItem(`yoma_deck_saved:${ADDRESS}`, JSON.stringify(['old']));
    vi.resetModules();
    deck = await import('./deckPrefs');
    deck.activateDeckPrefs(ADDRESS);
    fetchMock.mockResolvedValue(
      json(200, remoteBody({ deck: { saved: ['s1'], skipped: ['k1'], tutorialDone: true } })),
    );

    expect(deck.isDeckPrefsHydrated()).toBe(false);
    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/_matrix/client/v3/user/${encodeURIComponent(USER)}/account_data/${TYPE}`);
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ Authorization: 'Bearer tok' }); // no Content-Type on a GET
    expect(deck.isDeckPrefsHydrated()).toBe(true);
    expect(deck.getSaved()).toEqual(['s1']);
    expect(deck.getSkipped()).toEqual(['k1']);
    expect(deck.isDeckTutorialDone()).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(`yoma_deck_saved:${ADDRESS}`)!)).toEqual(['s1']);
  });

  it('unions unsaved local choices, never writes, and hydration writes them back later', async () => {
    deck.saveCard('mine');
    fetchMock.mockResolvedValue(
      json(200, remoteBody({ deck: { saved: ['s1'], skipped: ['mine', 'k1'], tutorialDone: false } })),
    );

    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(true);
    expect(deck.getSaved().sort()).toEqual(['mine', 's1']);
    expect(deck.getSkipped()).toEqual(['k1']); // saved wins over skipped, as in hydration
    // Only the one GET: no PUT from the early path.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The Data Store attaches later: the unsaved choice is still written back (it stayed dirty).
    const client = fakeClient(remoteBody({ deck: { saved: ['s1'], skipped: ['k1'], tutorialDone: false } }));
    await deck.hydrateDeckPrefsFromMatrix(client as any);
    expect(client.setAccountData).toHaveBeenCalledTimes(1);
    const written = (client.writes[0] as { v1: { deck: { saved: string[] } } }).v1.deck.saved;
    expect(written.sort()).toEqual(['mine', 's1']);
  });

  it("404 (no value yet) keeps today's path: gate stays closed, nothing changes", async () => {
    deck.setDeckTutorialDone();
    const before = { saved: deck.getSaved(), skipped: deck.getSkipped(), t: deck.isDeckTutorialDone() };
    fetchMock.mockResolvedValue(json(404, { errcode: 'M_NOT_FOUND' }));
    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(false);
    expect(deck.isDeckPrefsHydrated()).toBe(false);
    expect({ saved: deck.getSaved(), skipped: deck.getSkipped(), t: deck.isDeckTutorialDone() }).toEqual(before);
  });

  it("a network error or a 401/500 keeps today's path", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(json(401, { errcode: 'M_UNKNOWN_TOKEN' }));
    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(json(500, {}));
    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(false);
    expect(deck.isDeckPrefsHydrated()).toBe(false);
  });

  it("an invalid value (no v1 / malformed) keeps today's path", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { v2: { anything: true } }));
    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(json(200, remoteBody({ notDeck: 1 })));
    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(false);
    expect(deck.isDeckPrefsHydrated()).toBe(false);
  });

  it('a slow answer (over 5 s) is dropped', async () => {
    vi.useFakeTimers();
    let resolveFetch!: (r: Response) => void;
    fetchMock.mockImplementation(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise<Response>((resolve, reject) => {
          resolveFetch = resolve;
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    const p = deck.prefetchDeckPrefs(opts());
    await vi.advanceTimersByTimeAsync(5001);
    resolveFetch(json(200, remoteBody({ deck: { saved: ['late'], skipped: [], tutorialDone: true } })));
    await expect(p).resolves.toBe(false);
    expect(deck.getSaved()).toEqual([]);
    expect(deck.isDeckPrefsHydrated()).toBe(false);
  });

  it('wrong user: saved tokens of another account are never used', async () => {
    await expect(deck.prefetchDeckPrefs(opts({ userId: '@did-ixo-ixo1bob:ixo.test' }))).resolves.toBe(false);
    await expect(deck.prefetchDeckPrefs(opts({ forAddress: 'ixo1bob' }))).resolves.toBe(false);
    await expect(deck.prefetchDeckPrefs(opts({ accessToken: undefined }))).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an answer that arrives after sign-out or an account switch is dropped', async () => {
    let resolveFetch!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((r) => (resolveFetch = r)));
    const p = deck.prefetchDeckPrefs(opts());
    deck.clearDeckPrefsStorage();
    deck.activateDeckPrefs(ADDRESS); // even the same account again
    resolveFetch(json(200, remoteBody({ deck: { saved: ['x'], skipped: [], tutorialDone: true } })));
    await expect(p).resolves.toBe(false);
    expect(deck.getSaved()).toEqual([]);
    expect(deck.isDeckPrefsHydrated()).toBe(false);
  });

  it('an answer that arrives after Matrix hydration is dropped (Matrix stays the source of truth)', async () => {
    let resolveFetch!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((r) => (resolveFetch = r)));
    const p = deck.prefetchDeckPrefs(opts());
    await deck.hydrateDeckPrefsFromMatrix(
      fakeClient(remoteBody({ deck: { saved: ['fromMatrix'], skipped: [], tutorialDone: true } })) as any,
    );
    resolveFetch(json(200, remoteBody({ deck: { saved: ['stale'], skipped: [], tutorialDone: false } })));
    await expect(p).resolves.toBe(false);
    expect(deck.getSaved()).toEqual(['fromMatrix']);
  });

  it('is not tried again once hydration settled', async () => {
    await deck.hydrateDeckPrefsFromMatrix(fakeClient(undefined) as any);
    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sign-out closes the gate again', async () => {
    fetchMock.mockResolvedValue(json(200, remoteBody({ deck: { saved: ['s1'], skipped: [], tutorialDone: true } })));
    await deck.prefetchDeckPrefs(opts());
    expect(deck.isDeckPrefsHydrated()).toBe(true);
    deck.clearDeckPrefsStorage();
    expect(deck.isDeckPrefsHydrated()).toBe(false);
  });
});

/** Review finding 1: choices made while the deck shows the early value, before the Data Store is up. */
describe('choices made before the Data Store is attached', () => {
  const server = (saved: string[], skipped: string[], updatedAt = 100) =>
    remoteBody({ deck: { saved, skipped, tutorialDone: true }, updatedAt });
  async function reopen() {
    vi.resetModules();
    deck = await import('./deckPrefs');
    deck.activateDeckPrefs(ADDRESS);
  }

  it('(a) survive closing the page: reopened, the early read keeps them and hydration writes them', async () => {
    fetchMock.mockResolvedValue(json(200, server(['A'], ['B', 'C'])));
    await deck.prefetchDeckPrefs(opts());
    deck.skipCard('NEW1');
    deck.saveCard('NEW2');
    // The page closes here: no client was ever attached, nothing was written.
    await reopen();
    await expect(deck.prefetchDeckPrefs(opts())).resolves.toBe(true);
    expect(deck.getSaved().sort()).toEqual(['A', 'NEW2']);
    expect(deck.getSkipped().sort()).toEqual(['B', 'C', 'NEW1']);

    const client = fakeClient(server(['A'], ['B', 'C']));
    await deck.hydrateDeckPrefsFromMatrix(client as any);
    expect(client.setAccountData).toHaveBeenCalledTimes(1);
    const w = (client.writes[0] as { v1: { deck: { saved: string[]; skipped: string[] } } }).v1.deck;
    expect(w.saved.sort()).toEqual(['A', 'NEW2']);
    expect(w.skipped.sort()).toEqual(['B', 'C', 'NEW1']);

    // Written: a later reopen does not apply them again over a newer server value.
    await reopen();
    fetchMock.mockResolvedValue(json(200, server([], [], 300)));
    await deck.prefetchDeckPrefs(opts());
    expect(deck.getSaved()).toEqual([]);
    expect(deck.getSkipped()).toEqual([]);
  });

  it('(b) an undo is not reverted by hydration', async () => {
    fetchMock.mockResolvedValue(json(200, server(['A'], ['B', 'C'])));
    await deck.prefetchDeckPrefs(opts());
    deck.restoreCard('A');
    deck.restoreAllSkipped();
    const client = fakeClient(server(['A'], ['B', 'C']));
    await deck.hydrateDeckPrefsFromMatrix(client as any);
    expect(deck.getSaved()).toEqual([]);
    expect(deck.getSkipped()).toEqual([]);
    const w = (client.writes[0] as { v1: { deck: { saved: string[]; skipped: string[] } } }).v1.deck;
    expect(w).toMatchObject({ saved: [], skipped: [] });
  });

  it('(c) an older cached value does not replace the newer early value', async () => {
    fetchMock.mockResolvedValue(json(200, server(['A'], [], 200)));
    await deck.prefetchDeckPrefs(opts());
    await deck.hydrateDeckPrefsFromMatrix(fakeClient(server([], [], 100)) as any);
    expect(deck.getSaved()).toEqual(['A']);
    // A newer value (live sync, another device) still applies.
    await deck.hydrateDeckPrefsFromMatrix(fakeClient(server(['Z'], [], 300)) as any);
    expect(deck.getSaved()).toEqual(['Z']);
  });

  it('(d) the early value opens the deck but does not count as the Data Store being up', async () => {
    fetchMock.mockResolvedValue(json(200, server(['A'], [])));
    await deck.prefetchDeckPrefs(opts());
    expect(deck.isDeckPrefsHydrated()).toBe(true);
    expect(deck.isDeckPrefsMatrixHydrated()).toBe(false);
    await deck.hydrateDeckPrefsFromMatrix(fakeClient(server(['A'], [])) as any);
    expect(deck.isDeckPrefsMatrixHydrated()).toBe(true);
  });

  it('a write that fails keeps the choice for the next attempt and the next visit', async () => {
    const client = fakeClient(server([], []));
    client.setAccountData.mockRejectedValueOnce(new Error('offline'));
    deck.saveCard('X');
    await deck.hydrateDeckPrefsFromMatrix(client as any);
    await reopen();
    fetchMock.mockResolvedValue(json(200, server([], [], 500)));
    await deck.prefetchDeckPrefs(opts());
    expect(deck.getSaved()).toEqual(['X']);
  });
});
