// Starts (or reuses) the download of the claim form's SurveyJS code. Cheap to call many times:
// the claim form calls it on mount, and a screen that shows a "start claim" button can call it
// when the button appears so the form opens without waiting for it.
import { quietChunkLoad } from 'lib/chunkRecovery';

export type ClaimFormSurvey = typeof import('./collectionFormSurvey');

let pending: Promise<ClaimFormSurvey> | null = null;
/** `pending` was started by a quiet prefetch: a real load starts its own (loud) import. */
let pendingIsPrefetch = false;

function startLoad(): Promise<ClaimFormSurvey> {
  const p = import(/* webpackChunkName: "claim-form-survey" */ './collectionFormSurvey').catch((err) => {
    if (pending === p) pending = null; // allow a retry on the next call
    throw err;
  });
  pending = p;
  return p;
}

export function loadClaimFormSurvey(): Promise<ClaimFormSurvey> {
  // A real load never relies on a prefetch alone: webpack shares the chunk download already in
  // flight, and this import() gets the usual retry and recovery if it fails.
  if (!pending || pendingIsPrefetch) {
    pendingIsPrefetch = false;
    return startLoad();
  }
  return pending;
}

/** Fire-and-forget prefetch; errors are left to the real load. */
export function prefetchClaimFormSurvey(): void {
  if (typeof window === 'undefined' || pending) return;
  // Quiet: a failed prefetch never reloads the page or shows the chunk message.
  pendingIsPrefetch = true;
  quietChunkLoad(startLoad).catch(() => {});
}
