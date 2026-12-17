/**
 * The one door to the Matrix runtime chunk (`lib/matrix/runtime`: matrix-js-sdk, the crypto
 * wasm loader and the client lifecycle). App-shell code never imports the SDK at run time.
 *
 * - `loadMatrixRuntime()` imports the chunk once; a failed import (offline, stale deploy) is not
 *   cached, so the next call tries again.
 * - `getLoadedMatrixRuntime()` returns the module once it has loaded, else null. A Matrix client
 *   can only exist after the chunk loaded, so sign-out and stop paths use this and never wait
 *   for, or depend on, a chunk download.
 */
export type MatrixRuntime = typeof import('./runtime');

let loaded: MatrixRuntime | null = null;
let pending: Promise<MatrixRuntime> | null = null;

export function loadMatrixRuntime(): Promise<MatrixRuntime> {
  if (loaded) return Promise.resolve(loaded);
  if (!pending) {
    pending = import('./runtime').then(
      (mod) => {
        loaded = mod;
        return mod;
      },
      (err) => {
        pending = null;
        throw err;
      },
    );
  }
  return pending;
}

export function getLoadedMatrixRuntime(): MatrixRuntime | null {
  return loaded;
}
