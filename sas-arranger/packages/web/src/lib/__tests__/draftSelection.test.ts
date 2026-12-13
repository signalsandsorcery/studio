/**
 * The reported failure (Steve 2026-08-09): push significantly updated stems,
 * the arranger correctly says the mix predates them, click "update this mix
 * to the latest sync" — and the SAME mix is still on screen, still carrying
 * the same notice. One way that happens with a perfectly good backend is the
 * selection snapping back to an earlier draft the moment the project list
 * refetches, which every child-spawning path triggers.
 *
 * These tests pin the rule that makes that impossible: a child mix, once
 * selected, stays selected.
 */
import { describe, expect, it } from 'vitest';
import type { DraftSummary } from '@signalsandsorcery/arranger-contract';

import {
  INITIAL_DRAFT_SELECTION,
  nextDraftSelection,
  selectDraft,
  type DraftSelectionState,
} from '../draftSelection';

const draft = (
  id: string,
  status: DraftSummary['status'] = 'ready',
  extra?: Partial<DraftSummary>
): DraftSummary => ({
  draft_id: id,
  status,
  created_at: '2026-08-09T12:00:00Z',
  duration_seconds: 262,
  from_latest_bundle: true,
  ...extra,
});

/** One turn of the crank: what the component does on each render. */
const step = (
  state: DraftSelectionState,
  drafts: readonly DraftSummary[],
  createdDraftId: string | null = null
): DraftSelectionState => nextDraftSelection({ ...state, drafts, createdDraftId });

describe('nextDraftSelection — auto-pick', () => {
  it('selects nothing when the project has no drafts', () => {
    expect(step(INITIAL_DRAFT_SELECTION, [])).toEqual(INITIAL_DRAFT_SELECTION);
  });

  it('auto-picks the first READY draft, not merely the first', () => {
    const state = step(INITIAL_DRAFT_SELECTION, [
      draft('queued-1', 'queued'),
      draft('ready-1', 'ready'),
    ]);
    expect(state.selected).toBe('ready-1');
  });

  it('falls back to the first draft when none is ready yet', () => {
    const state = step(INITIAL_DRAFT_SELECTION, [
      draft('rendering-1', 'rendering'),
      draft('queued-1', 'queued'),
    ]);
    expect(state.selected).toBe('rendering-1');
  });

  it('does not re-auto-pick once something is selected', () => {
    let state = step(INITIAL_DRAFT_SELECTION, [draft('a')]);
    state = step(state, [draft('a'), draft('b')]);
    expect(state.selected).toBe('a');
  });
});

describe('nextDraftSelection — a child mix stays selected (the reported bug)', () => {
  const parent = draft('parent-mix', 'ready', { from_latest_bundle: false });

  it('keeps a refresh child through the refetch that follows it', () => {
    let state = step(INITIAL_DRAFT_SELECTION, [parent]);
    expect(state.selected).toBe('parent-mix');

    // Refresh returns the child and the page selects it. The child is not in
    // the list yet — the invalidated project query has not come back.
    state = selectDraft(state, 'refresh-child');
    state = step(state, [parent]);
    expect(state.selected).toBe('refresh-child');

    // …now it lands, queued.
    state = step(state, [parent, draft('refresh-child', 'queued')]);
    expect(state.selected).toBe('refresh-child');

    // …and finishes rendering.
    state = step(state, [parent, draft('refresh-child', 'ready')]);
    expect(state.selected).toBe('refresh-child');
  });

  it('keeps the refresh child even when a "New draft" was made EARLIER', () => {
    // This is the exact clobber: the create mutation keeps returning its
    // draft id for the life of the page, so any later refetch re-applied it
    // and threw the refresh child off screen.
    let state = step(INITIAL_DRAFT_SELECTION, [parent], 'created-mix');
    expect(state.selected).toBe('created-mix');

    state = step(state, [parent, draft('created-mix')], 'created-mix');
    expect(state.selected).toBe('created-mix');

    // User goes back to the older mix and refreshes it.
    state = selectDraft(state, 'parent-mix');
    state = selectDraft(state, 'refresh-child');
    state = step(state, [parent, draft('created-mix')], 'created-mix');
    expect(state.selected).toBe('refresh-child');

    // Several refetches later, still the child.
    state = step(state, [parent, draft('created-mix'), draft('refresh-child', 'queued')], 'created-mix');
    state = step(state, [parent, draft('created-mix'), draft('refresh-child', 'ready')], 'created-mix');
    expect(state.selected).toBe('refresh-child');
  });

  it('keeps a remix child against a lingering created id', () => {
    let state = step(INITIAL_DRAFT_SELECTION, [parent], 'created-mix');
    state = selectDraft(state, 'remix-child');
    state = step(state, [parent, draft('created-mix')], 'created-mix');
    expect(state.selected).toBe('remix-child');
  });

  it('keeps an edit child against a lingering created id', () => {
    let state = step(INITIAL_DRAFT_SELECTION, [parent], 'created-mix');
    state = selectDraft(state, 'edit-child');
    state = step(state, [parent, draft('created-mix')], 'created-mix');
    expect(state.selected).toBe('edit-child');
  });

  it('survives a burst of refetches with no change in between', () => {
    let state = selectDraft(step(INITIAL_DRAFT_SELECTION, [parent], 'created'), 'refresh-child');
    for (let i = 0; i < 25; i++) {
      state = step(state, [parent, draft('created')], 'created');
    }
    expect(state.selected).toBe('refresh-child');
  });

  it('honours a genuinely NEW "New draft" after a refresh', () => {
    // The once-only rule must not become a never-again rule.
    let state = step(INITIAL_DRAFT_SELECTION, [parent], 'created-1');
    state = selectDraft(state, 'refresh-child');
    state = step(state, [parent], 'created-1');
    expect(state.selected).toBe('refresh-child');

    state = step(state, [parent], 'created-2');
    expect(state.selected).toBe('created-2');
  });

  it('never re-applies the same created id twice, even across many list changes', () => {
    let state = step(INITIAL_DRAFT_SELECTION, [], 'created-1');
    expect(state.selected).toBe('created-1');
    state = selectDraft(state, 'chosen-by-user');
    for (const list of [[draft('a')], [draft('a'), draft('b')], [draft('a'), draft('b'), draft('c')]]) {
      state = step(state, list, 'created-1');
    }
    expect(state.selected).toBe('chosen-by-user');
  });
});

describe('nextDraftSelection — explicit user picks', () => {
  it('respects the dropdown over the auto-pick', () => {
    let state = step(INITIAL_DRAFT_SELECTION, [draft('a'), draft('b')]);
    expect(state.selected).toBe('a');
    state = selectDraft(state, 'b');
    state = step(state, [draft('a'), draft('b')]);
    expect(state.selected).toBe('b');
  });

  it('re-auto-picks after the selection is cleared', () => {
    let state = selectDraft(step(INITIAL_DRAFT_SELECTION, [draft('a'), draft('b')]), null);
    state = step(state, [draft('a'), draft('b')]);
    expect(state.selected).toBe('a');
  });

  it('is a pure function of its input — no hidden state between calls', () => {
    const input = {
      selected: 'x',
      honoredCreatedDraftId: null,
      drafts: [draft('x')],
      createdDraftId: null,
    };
    expect(nextDraftSelection(input)).toEqual(nextDraftSelection(input));
    expect(input.selected).toBe('x'); // not mutated
  });
});
