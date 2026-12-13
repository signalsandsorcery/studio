/**
 * Embedded follow rule — the embed lands on (and follows) the DESKTOP APP's
 * bound project, while never hijacking manual in-view browsing.
 *
 * Pure decision logic (modeled on draftSelection.ts) so the whole matrix is
 * unit-testable: the HostProjectFollower component feeds it the host context
 * (lib/hostProject.ts), the ['projects'] listing, and the ensure-mutation
 * state, and executes whatever single action falls out.
 *
 * Invariants encoded here:
 *  - An unchanged host documentId NEVER re-navigates (rule 2): once handled,
 *    the user may browse anywhere inside the embed; only a real host-side
 *    project switch pulls the view back.
 *  - A missing cloud row triggers exactly ONE ensure per documentId per
 *    session (rules 5–7): a 429/network failure must not loop.
 *  - A match found in the listing outranks a pending/failed ensure (rule 4
 *    precedes 5–6): a row created concurrently — e.g. by a push — wins.
 */
import type { ProjectSummary } from '@signalsandsorcery/arranger-contract';

import type { HostProjectContext } from './hostProject';

export interface FollowState {
  /** Last host documentId acted on — an unchanged context never re-navigates. */
  handledDocumentId: string | null;
  /** documentIds already given their one ensure attempt (success OR failure). */
  ensureAttempted: readonly string[];
}

export const INITIAL_FOLLOW_STATE: FollowState = {
  handledDocumentId: null,
  ensureAttempted: [],
};

export interface FollowInputs {
  state: FollowState;
  context: HostProjectContext | null;
  /** null while the ['projects'] listing is loading or errored. */
  projects: readonly ProjectSummary[] | null;
  ensurePending: boolean;
}

export type FollowAction =
  | { kind: 'none'; state: FollowState }
  | { kind: 'navigate'; state: FollowState; projectId: string }
  | { kind: 'ensure'; state: FollowState; documentId: string; title: string | null };

export function nextFollowAction(inputs: FollowInputs): FollowAction {
  const { state, context, projects, ensurePending } = inputs;
  // 1. No host context: standalone browser, or an app too old to post it.
  if (context === null) return { kind: 'none', state };
  // 2. Already acted on this documentId — periodic reposts and manual
  //    browsing both land here.
  if (context.documentId === state.handledDocumentId) return { kind: 'none', state };
  // 3. Listing not available yet — defer; the effect re-evaluates on data.
  if (projects === null) return { kind: 'none', state };
  // 4. The bound project has a cloud row: follow it.
  const match = projects.find((p) => p.document_id === context.documentId);
  if (match) {
    return {
      kind: 'navigate',
      state: { ...state, handledDocumentId: context.documentId },
      projectId: match.project_id,
    };
  }
  // 5–6. No row: at most one in-flight ensure, at most one attempt ever.
  if (ensurePending) return { kind: 'none', state };
  if (state.ensureAttempted.includes(context.documentId)) return { kind: 'none', state };
  // 7. Create the entry (it will list as never-pushed until the first push).
  return {
    kind: 'ensure',
    state: { ...state, ensureAttempted: [...state.ensureAttempted, context.documentId] },
    documentId: context.documentId,
    title: context.title,
  };
}

/**
 * Ensure resolved: navigate only if the host is STILL on the project we
 * ensured — a fast project switch mid-flight must not yank the view to the
 * previous project (the new context follows through nextFollowAction).
 */
export function afterEnsureSuccess(
  state: FollowState,
  ensuredDocumentId: string,
  currentDocumentId: string | null
): { state: FollowState; navigate: boolean } {
  if (ensuredDocumentId !== currentDocumentId) return { state, navigate: false };
  return {
    state: { ...state, handledDocumentId: ensuredDocumentId },
    navigate: true,
  };
}
