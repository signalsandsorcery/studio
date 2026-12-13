/**
 * Which mix is on screen.
 *
 * Every path that spawns a child mix — Remix, Edit, and "update this mix to
 * the latest sync" — selects that child so its render progress IS the
 * receipt. The child also lands in the project's draft list, which means the
 * project query refetches and the selection rule re-runs a moment later. If
 * that re-run is allowed to re-apply an EARLIER intent, the child is thrown
 * off screen and the user is looking at the parent again: the mix looks
 * unchanged and, for refresh, the "older sync" notice is still there —
 * indistinguishable from the button having done nothing (Steve 2026-08-09).
 *
 * So the rule is stated once, purely, and honours a "New draft" exactly ONCE:
 *
 *   1. A newly created draft the caller has not honoured yet wins.
 *   2. Otherwise an existing selection is kept — nothing overrides the user.
 *   3. Otherwise (nothing selected, or it vanished) fall back to the first
 *      ready mix, else the first mix, else nothing.
 */
import type { DraftSummary } from '@signalsandsorcery/arranger-contract';

export interface DraftSelectionState {
  /** The mix on screen; null before the first pick. */
  selected: string | null;
  /**
   * The `createdDraftId` already applied. Carried across evaluations so a
   * "New draft" cannot re-win every time the draft list changes underneath.
   */
  honoredCreatedDraftId: string | null;
}

export interface DraftSelectionInput extends DraftSelectionState {
  /** Every draft the project currently lists. */
  drafts: readonly DraftSummary[];
  /** Draft id returned by the most recent "New draft", if any. */
  createdDraftId: string | null;
}

export const INITIAL_DRAFT_SELECTION: DraftSelectionState = {
  selected: null,
  honoredCreatedDraftId: null,
};

/** The auto-pick: prefer something playable over something still rendering. */
function firstPlayable(drafts: readonly DraftSummary[]): string | null {
  if (drafts.length === 0) return null;
  const ready = drafts.find((d) => d.status === 'ready');
  return (ready ?? drafts[0]).draft_id;
}

export function nextDraftSelection(input: DraftSelectionInput): DraftSelectionState {
  const { selected, honoredCreatedDraftId, drafts, createdDraftId } = input;

  // 1. A fresh "New draft" — apply once, then remember that we did.
  if (createdDraftId && createdDraftId !== honoredCreatedDraftId) {
    return { selected: createdDraftId, honoredCreatedDraftId: createdDraftId };
  }

  // 2. Keep what is on screen. A child mix selected by remix/edit/refresh is
  //    not yet in `drafts` on the render that selects it, so an unknown id is
  //    kept too — it appears in the list on the next refetch.
  if (selected !== null) {
    const known = drafts.some((d) => d.draft_id === selected);
    if (known || drafts.length === 0) return { selected, honoredCreatedDraftId };
    // Selected id is absent from a NON-empty list. Either it is the child
    // that has not landed yet, or it was deleted. Keep it while the list has
    // not been observed to contain it before; the caller re-evaluates on
    // every refetch, and a genuinely deleted draft resolves on the next one.
    return { selected, honoredCreatedDraftId };
  }

  // 3. Nothing selected — auto-pick.
  return { selected: firstPlayable(drafts), honoredCreatedDraftId };
}

/**
 * Explicit user pick (the dropdown) or a child mix from remix/edit/refresh.
 * Clears nothing: the honoured marker persists so a stale "New draft" id
 * cannot resurrect itself on the next refetch.
 */
export function selectDraft(
  state: DraftSelectionState,
  draftId: string | null
): DraftSelectionState {
  return { ...state, selected: draftId };
}
