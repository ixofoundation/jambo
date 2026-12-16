// Starts (or reuses) the download of the claim form's SurveyJS code. Cheap to call many times:
// the claim form calls it on mount, and a screen that shows a "start claim" button can call it
// when the button appears so the form opens without waiting for it.
export type ClaimFormSurvey = typeof import('./collectionFormSurvey');

let pending: Promise<ClaimFormSurvey> | null = null;

export function loadClaimFormSurvey(): Promise<ClaimFormSurvey> {
  if (!pending) {
    pending = import(/* webpackChunkName: "claim-form-survey" */ './collectionFormSurvey').catch((err) => {
      pending = null; // allow a retry on the next call
      throw err;
    });
  }
  return pending;
}

/** Fire-and-forget prefetch; errors are left to the real load. */
export function prefetchClaimFormSurvey(): void {
  if (typeof window === 'undefined') return;
  loadClaimFormSurvey().catch(() => {});
}
