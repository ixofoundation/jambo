import { describe, expect, it } from 'vitest';

import reducer, { clearDraft, saveDraft } from './claimDraftsSlice';

const draft = (data: Record<string, any>) => ({ surveyMode: 'claim' as const, surveyTemplate: '{}', surveyData: data, updatedAt: 1 });

describe('claimDrafts draftId', () => {
  it('is set on the first save and kept while the draft is edited', () => {
    let s = reducer(undefined, saveDraft({ collectionId: '29', draft: draft({ a: 1 }) }));
    const id = s.byCollectionId['29'].draftId;
    expect(id).toMatch(/\S{6,}/);
    s = reducer(s, saveDraft({ collectionId: '29', draft: draft({ a: 2 }) }));
    expect(s.byCollectionId['29'].draftId).toBe(id);
    expect(s.byCollectionId['29'].surveyData).toEqual({ a: 2 });
  });

  it('a draft started afresh (after clear) gets a new id', () => {
    let s = reducer(undefined, saveDraft({ collectionId: '29', draft: draft({ a: 1 }) }));
    const id = s.byCollectionId['29'].draftId;
    s = reducer(s, clearDraft('29'));
    s = reducer(s, saveDraft({ collectionId: '29', draft: draft({ a: 1 }) }));
    expect(s.byCollectionId['29'].draftId).not.toBe(id);
  });

  it('a draft saved before draftId existed (persisted) gets one on its next save', () => {
    const old = { byCollectionId: { '29': draft({ a: 1 }) } };
    const s = reducer(old, saveDraft({ collectionId: '29', draft: draft({ a: 3 }) }));
    expect(s.byCollectionId['29'].draftId).toBeTruthy();
  });
});
