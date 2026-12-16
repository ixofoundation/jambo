/**
 * Recovery from code chunks that fail to load (a deploy replaced them, or the
 * connection dropped), now that most of the app loads on demand.
 *
 * Every on-demand load (`import()`, JS and CSS) goes through webpack's chunk
 * loader, which this wraps once at start-up:
 *
 * 1. A failed chunk is tried once more after a short pause.
 * 2. If that fails too, the page reloads, at most once per build (the build id
 *    is remembered in sessionStorage), and only when that is safe: online, no
 *    signing / submit / payment running (`holdReload`), and nothing typed on
 *    the page that a reload would silently throw away.
 * 3. Otherwise a message with a "Reload" button is shown (ChunkErrorNotice),
 *    and the error still reaches the caller, which handles it as before.
 *
 * Page chunks are not loaded through here: Next itself does a full navigation
 * when a page's code is missing.
 */

export const RETRY_DELAY_MS = 1500;
const RELOADED_KEY = 'jambo:chunk-reload-build';

type ChunkLoader = (chunkId: string | number) => Promise<unknown>;
export interface WebpackRuntime {
  e: ChunkLoader;
}

/** webpack 5 ChunkLoadError, mini-css-extract's CSS_CHUNK_LOAD_FAILED, and the browsers' own module-script errors. */
export function isChunkLoadError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; message?: string };
  return (
    e.name === 'ChunkLoadError' ||
    e.code === 'CSS_CHUNK_LOAD_FAILED' ||
    /Loading (CSS )?chunk [\w-]+ failed/i.test(e.message ?? '')
  );
}

// ---------------------------------------------------------------------------
// Work that a reload must never interrupt
// ---------------------------------------------------------------------------
let holds = 0;

/**
 * Keep the page from reloading by itself while `release()` has not been
 * called: signing, claim submit, payments. Returns `release` (idempotent).
 */
export function holdReload(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
  };
}

/** Run `work` with the reload held. */
export async function withReloadHeld<T>(work: () => Promise<T>): Promise<T> {
  const release = holdReload();
  try {
    return await work();
  } finally {
    release();
  }
}

export function isReloadHeld(): boolean {
  return holds > 0;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------
export type Recovery = 'reload' | 'notice';

export interface RecoveryFacts {
  online: boolean;
  held: boolean;
  typedInput: boolean;
  /** This tab already reloaded once for a failed chunk of this build. */
  reloadedThisBuild: boolean;
}

export function decideRecovery(f: RecoveryFacts): Recovery {
  if (!f.online || f.held || f.typedInput || f.reloadedThisBuild) return 'notice';
  return 'reload';
}

/**
 * Something typed on the page that a reload would lose: a non-empty text
 * field or text area the person can edit, or editable text. Conservative on
 * purpose: when in doubt, the message is shown instead of reloading.
 */
export function hasTypedInput(
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
): boolean {
  if (!doc) return false;
  const fields = doc.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    'input, textarea, select',
  );
  for (const field of Array.from(fields)) {
    if (field.disabled || (field as HTMLInputElement).readOnly) continue;
    if (field.tagName === 'SELECT') {
      // A choice made in a list: some option differs from the page's default.
      const options = Array.from((field as HTMLSelectElement).options ?? []);
      if (options.some((o) => o.selected !== o.defaultSelected)) return true;
      continue;
    }
    const type = (field.getAttribute('type') || 'text').toLowerCase();
    if (field.tagName === 'INPUT' && (type === 'radio' || type === 'checkbox')) {
      if ((field as HTMLInputElement).checked) return true;
      continue;
    }
    // A chosen file (an evidence photo or document): its value is the file name.
    if (field.tagName === 'INPUT' && type === 'file') {
      if (field.value) return true;
      continue;
    }
    if (field.tagName === 'INPUT' && ['hidden', 'button', 'submit', 'reset', 'range', 'color', 'image'].includes(type))
      continue;
    if (field.value && field.value.trim() !== '') return true;
  }
  return !!doc.querySelector('[contenteditable=""], [contenteditable="true"]');
}

// ---------------------------------------------------------------------------
// The message
// ---------------------------------------------------------------------------
type Listener = (visible: boolean) => void;
let noticeVisible = false;
const listeners = new Set<Listener>();

export function subscribeChunkNotice(listener: Listener): () => void {
  listeners.add(listener);
  listener(noticeVisible);
  return () => {
    listeners.delete(listener);
  };
}

export function showChunkNotice(): void {
  noticeVisible = true;
  listeners.forEach((l) => l(true));
}

export function dismissChunkNotice(): void {
  noticeVisible = false;
  listeners.forEach((l) => l(false));
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function buildId(): string {
  try {
    return (window as unknown as { __NEXT_DATA__?: { buildId?: string } }).__NEXT_DATA__?.buildId || 'unknown';
  } catch {
    return 'unknown';
  }
}

function reloadedThisBuild(): boolean {
  try {
    return sessionStorage.getItem(RELOADED_KEY) === buildId();
  } catch {
    // No sessionStorage: never reload, the message is the safe answer.
    return true;
  }
}

/** What happens after the retry failed too. Exported for tests. */
export function recoverFromChunkFailure(reload: () => void = () => window.location.reload()): Recovery {
  const decision = decideRecovery({
    online: typeof navigator === 'undefined' || navigator.onLine !== false,
    held: isReloadHeld(),
    typedInput: hasTypedInput(),
    reloadedThisBuild: reloadedThisBuild(),
  });
  if (decision === 'reload') {
    try {
      sessionStorage.setItem(RELOADED_KEY, buildId());
    } catch {
      // checked above: sessionStorage works
    }
    reload();
  } else {
    showChunkNotice();
  }
  return decision;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Quiet loads: prefetches nobody waits for
// ---------------------------------------------------------------------------
let quietDepth = 0;

/**
 * Start a prefetch (`quietChunkLoad(() => import('…'))`). Chunks requested
 * while `start` runs (webpack requests them synchronously inside `import()`)
 * are retried once as usual, but a failure only rejects to the caller: no
 * reload, no message, and the one automatic reload of this build is kept for
 * code someone needs. A real load of the same chunk recovers as before.
 */
export function quietChunkLoad<T>(start: () => Promise<T>): Promise<T> {
  quietDepth += 1;
  try {
    return start();
  } finally {
    quietDepth -= 1;
  }
}

/** Wrap a webpack runtime's chunk loader (retry once, then recover). Exported for tests. */
export function wrapChunkLoader(runtime: WebpackRuntime, recover: () => void = () => recoverFromChunkFailure()): void {
  const load = runtime.e as ChunkLoader & { __jamboRecovery?: true };
  if (load.__jamboRecovery) return;
  const wrapped: ChunkLoader & { __jamboRecovery?: true } = (chunkId) => {
    const quiet = quietDepth > 0;
    return load(chunkId).catch((err: unknown) => {
      if (!isChunkLoadError(err)) throw err;
      return wait(RETRY_DELAY_MS)
        .then(() => load(chunkId))
        .catch((again: unknown) => {
          if (isChunkLoadError(again) && !quiet) recover();
          throw again;
        });
    });
  };
  wrapped.__jamboRecovery = true;
  runtime.e = wrapped;
}

declare const __webpack_require__: WebpackRuntime | undefined;

/** Call once, at app start, in the browser. */
export function installChunkRecovery(): void {
  if (typeof window === 'undefined') return;
  // webpack replaces this free name with its runtime; elsewhere (tests) it does not exist.
  const runtime = typeof __webpack_require__ !== 'undefined' ? __webpack_require__ : undefined;
  if (runtime && typeof runtime.e === 'function') wrapChunkLoader(runtime);
}
