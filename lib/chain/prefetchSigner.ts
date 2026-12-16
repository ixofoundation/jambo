/**
 * Load the signing code ahead of the first signature, at idle, on screens
 * that show a signing button, so pressing it does not wait for the chunk.
 *
 * Once `providers/auth` imports `lib/authHub/signAndBroadcast` on demand
 * (plan item A1), this fetches that same chunk early; while the import is
 * still static it costs nothing. A failed prefetch is ignored: the real
 * import at signing time loads it again (and reports a failure there).
 */
import { quietChunkLoad } from 'lib/chunkRecovery';

let started = false;

type IdleWindow = Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };

export function prefetchSigner(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  const load = () => {
    // Quiet: a failed prefetch never reloads the page or shows the chunk message.
    quietChunkLoad(() => import('lib/authHub/signAndBroadcast')).catch(() => {
      started = false;
    });
  };
  const w = window as IdleWindow;
  // Safari has no requestIdleCallback: a short delay keeps it off the first paint.
  if (typeof w.requestIdleCallback === 'function') w.requestIdleCallback(load, { timeout: 3000 });
  else setTimeout(load, 1500);
}
