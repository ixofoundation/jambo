import { createSlice, PayloadAction } from '@reduxjs/toolkit';

interface ClaimDraft {
  // 'kyc' is no longer written (the old KYC form is gone). It stays in the type
  // because a persisted draft from before may still carry it; such a draft
  // matches no form mode, so it is never restored (persist v5 deletes them:
  // store/migrations.ts).
  surveyMode: 'bco' | 'bev' | 'claim' | 'view' | 'kyc';
  surveyTemplate: string;
  surveyData: Record<string, any>;
  updatedAt: number;
  /**
   * Set when the draft is first saved and kept while it is edited: tells one draft from a claim started
   * afresh, so another tab can see that this draft was already submitted (utils/claimSubmission).
   * Missing on drafts saved before it existed; they get one on their next save.
   */
  draftId?: string;
}

function newDraftId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

interface ClaimDraftsState {
  byCollectionId: Record<string, ClaimDraft>;
}

const initialState: ClaimDraftsState = {
  byCollectionId: {},
};

const claimDraftsSlice = createSlice({
  name: 'claimDrafts',
  initialState,
  reducers: {
    saveDraft: {
      reducer(state, action: PayloadAction<{ collectionId: string; draft: ClaimDraft; newDraftId: string }>) {
        const { collectionId, draft, newDraftId: fresh } = action.payload;
        const draftId = draft.draftId ?? state.byCollectionId[collectionId]?.draftId ?? fresh;
        state.byCollectionId[collectionId] = { ...draft, draftId };
      },
      prepare(payload: { collectionId: string; draft: ClaimDraft }) {
        return { payload: { ...payload, newDraftId: newDraftId() } };
      },
    },
    clearDraft(state, action: PayloadAction<string>) {
      delete state.byCollectionId[action.payload];
    },
    clearAllDrafts() {
      return initialState;
    },
  },
});

export const { saveDraft, clearDraft, clearAllDrafts } = claimDraftsSlice.actions;
export default claimDraftsSlice.reducer;
