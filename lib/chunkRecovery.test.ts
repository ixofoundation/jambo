import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeBrowser } from 'lib/authHub/testing/fakeBrowser';
import {
  RETRY_DELAY_MS,
  decideRecovery,
  dismissChunkNotice,
  hasTypedInput,
  holdReload,
  isChunkLoadError,
  quietChunkLoad,
  recoverFromChunkFailure,
  subscribeChunkNotice,
  withReloadHeld,
  wrapChunkLoader,
} from './chunkRecovery';

function chunkError(id = '123') {
  const err = new Error(`Loading chunk ${id} failed.\n(error: https://jambo.test/_next/static/chunks/${id}.js)`);
  err.name = 'ChunkLoadError';
  return err;
}

/** A document with the given fields (only what hasTypedInput reads). */
function doc(
  fields: Array<Partial<HTMLInputElement> & { tagName?: string; attrs?: Record<string, string> }>,
  editable = false,
) {
  const els = fields.map((f) => ({
    tagName: f.tagName ?? 'INPUT',
    disabled: false,
    readOnly: false,
    value: '',
    ...f,
    getAttribute: (n: string) => f.attrs?.[n] ?? null,
  }));
  return {
    querySelectorAll: () => els,
    querySelector: () => (editable ? {} : null),
  } as unknown as Document;
}

let visible = false;
let unsubscribe: () => void;
beforeEach(() => {
  installFakeBrowser('https://jambo.test/wallet');
  (globalThis.window as unknown as Record<string, unknown>).__NEXT_DATA__ = { buildId: 'build-1' };
  vi.stubGlobal('navigator', { onLine: true });
  unsubscribe = subscribeChunkNotice((v) => (visible = v));
  dismissChunkNotice();
});
afterEach(() => {
  unsubscribe();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('isChunkLoadError', () => {
  it('knows webpack, CSS and message forms, nothing else', () => {
    expect(isChunkLoadError(chunkError())).toBe(true);
    expect(isChunkLoadError(Object.assign(new Error('x'), { code: 'CSS_CHUNK_LOAD_FAILED' }))).toBe(true);
    expect(isChunkLoadError(new Error('Loading CSS chunk 77 failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Network request failed'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});

describe('decideRecovery', () => {
  const ok = { online: true, held: false, typedInput: false, reloadedThisBuild: false };
  it('reloads only when online, idle, nothing typed and not reloaded for this build yet', () => {
    expect(decideRecovery(ok)).toBe('reload');
    expect(decideRecovery({ ...ok, online: false })).toBe('notice');
    expect(decideRecovery({ ...ok, held: true })).toBe('notice');
    expect(decideRecovery({ ...ok, typedInput: true })).toBe('notice');
    expect(decideRecovery({ ...ok, reloadedThisBuild: true })).toBe('notice');
  });
});

describe('hasTypedInput', () => {
  it('a non-empty editable text field or text area counts', () => {
    expect(hasTypedInput(doc([{ value: 'Ada' }]))).toBe(true);
    expect(hasTypedInput(doc([{ tagName: 'TEXTAREA', value: 'my answer' }]))).toBe(true);
    expect(hasTypedInput(doc([], true))).toBe(true);
  });
  it('empty, whitespace, disabled, read-only, hidden, checkbox and file fields do not', () => {
    expect(
      hasTypedInput(
        doc([
          { value: '' },
          { value: '   ' },
          { value: 'x', disabled: true },
          { value: 'x', readOnly: true },
          { value: 'x', attrs: { type: 'hidden' } },
          { value: 'on', attrs: { type: 'checkbox' } },
          { value: '', attrs: { type: 'file' } },
        ]),
      ),
    ).toBe(false);
  });
  // Review finding 2: answers a reload would lose that are not typed text.
  it('a checked radio or checkbox, a chosen file and a changed select count', () => {
    expect(hasTypedInput(doc([{ value: 'yes', checked: true, attrs: { type: 'radio' } }]))).toBe(true);
    expect(hasTypedInput(doc([{ value: 'on', checked: true, attrs: { type: 'checkbox' } }]))).toBe(true);
    expect(hasTypedInput(doc([{ value: 'C:\\fakepath\\a.png', attrs: { type: 'file' } }]))).toBe(true);
    const option = (selected: boolean, defaultSelected: boolean) => ({ selected, defaultSelected });
    expect(
      hasTypedInput(doc([{ tagName: 'SELECT', options: [option(false, true), option(true, false)] } as any])),
    ).toBe(true);
    expect(
      hasTypedInput(doc([{ tagName: 'SELECT', options: [option(true, true), option(false, false)] } as any])),
    ).toBe(false);
  });
});

describe('recoverFromChunkFailure', () => {
  it('reloads once per build, then shows the message', () => {
    const reload = vi.fn();
    expect(recoverFromChunkFailure(reload)).toBe('reload');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(visible).toBe(false);
    // The same build fails again after the reload: no second reload.
    expect(recoverFromChunkFailure(reload)).toBe('notice');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(visible).toBe(true);
    // A new build may reload once more.
    dismissChunkNotice();
    (globalThis.window as unknown as Record<string, unknown>).__NEXT_DATA__ = { buildId: 'build-2' };
    expect(recoverFromChunkFailure(reload)).toBe('reload');
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('never reloads while signing, a submit or a payment holds it', async () => {
    const reload = vi.fn();
    const release = holdReload();
    expect(recoverFromChunkFailure(reload)).toBe('notice');
    release();
    release(); // idempotent
    let during: string | undefined;
    await withReloadHeld(async () => {
      during = recoverFromChunkFailure(reload);
    });
    expect(during).toBe('notice');
    expect(reload).not.toHaveBeenCalled();
    expect(recoverFromChunkFailure(reload)).toBe('reload');
  });

  it('offline: the message, no reload', () => {
    vi.stubGlobal('navigator', { onLine: false });
    const reload = vi.fn();
    expect(recoverFromChunkFailure(reload)).toBe('notice');
    expect(reload).not.toHaveBeenCalled();
  });

  it('typed input on the page: the message, no reload', () => {
    vi.stubGlobal('document', doc([{ tagName: 'TEXTAREA', value: 'half a claim answer' }]));
    const reload = vi.fn();
    expect(recoverFromChunkFailure(reload)).toBe('notice');
    expect(reload).not.toHaveBeenCalled();
    expect(visible).toBe(true);
  });
});

describe('wrapChunkLoader', () => {
  it('retries a failed chunk once and succeeds without recovery', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockRejectedValueOnce(chunkError()).mockResolvedValueOnce('ok');
    const runtime = { e: load };
    const recover = vi.fn();
    wrapChunkLoader(runtime, recover);
    const p = runtime.e('123');
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await expect(p).resolves.toBe('ok');
    expect(load).toHaveBeenCalledTimes(2);
    expect(recover).not.toHaveBeenCalled();
  });

  it('a second failure recovers and still rejects for the caller', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockRejectedValue(chunkError());
    const runtime = { e: load };
    const recover = vi.fn();
    wrapChunkLoader(runtime, recover);
    const p = runtime.e('123');
    const settled = p.catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(((await settled) as Error).name).toBe('ChunkLoadError');
    expect(load).toHaveBeenCalledTimes(2);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('other errors pass through untouched, and wrapping twice is a no-op', async () => {
    const load = vi.fn().mockRejectedValue(new Error('module threw'));
    const runtime = { e: load };
    const recover = vi.fn();
    wrapChunkLoader(runtime, recover);
    const once = runtime.e;
    wrapChunkLoader(runtime, recover);
    expect(runtime.e).toBe(once);
    await expect(runtime.e('1')).rejects.toThrow('module threw');
    expect(load).toHaveBeenCalledTimes(1);
    expect(recover).not.toHaveBeenCalled();
  });
});

// Review finding 2: a background prefetch that fails must not reload the page or show the message.
describe('quiet chunk loads (prefetches)', () => {
  it('a failed quiet load is retried, then rejected to its caller without recovery', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockRejectedValue(chunkError());
    const runtime = { e: load };
    const recover = vi.fn();
    wrapChunkLoader(runtime, recover);
    const p = quietChunkLoad(() => runtime.e('123'));
    const settled = p.catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(((await settled) as Error).name).toBe('ChunkLoadError');
    expect(load).toHaveBeenCalledTimes(2);
    expect(recover).not.toHaveBeenCalled();
  });

  it('a real load of the same chunk while a prefetch runs still recovers', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockRejectedValue(chunkError());
    const runtime = { e: load };
    const recover = vi.fn();
    wrapChunkLoader(runtime, recover);
    const quiet = quietChunkLoad(() => runtime.e('123')).catch((e: Error) => e);
    const loud = runtime.e('123').catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    await quiet;
    await loud;
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('quiet only covers loads started inside it', async () => {
    const load = vi.fn().mockResolvedValue('ok');
    const runtime = { e: load };
    wrapChunkLoader(runtime, vi.fn());
    await expect(quietChunkLoad(() => runtime.e('1'))).resolves.toBe('ok');
    expect(() =>
      quietChunkLoad(() => {
        throw new Error('sync');
      }),
    ).toThrow('sync');
  });
});
