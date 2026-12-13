/**
 * Embedded follow rule (Steve 2026-08-23): the embed must land on the app's
 * bound project (creating its cloud entry when never pushed), follow app-side
 * project switches without a restart, and never hijack manual browsing
 * inside the embed. Failure modes pinned here: an ensure 429/network error
 * must not retry-loop, and a fast project switch mid-ensure must not yank
 * the view to the previous project.
 */
import type { ProjectSummary } from '@signalsandsorcery/arranger-contract';
import { describe, expect, it } from 'vitest';

import type { HostProjectContext } from '../hostProject';
import {
  INITIAL_FOLLOW_STATE,
  afterEnsureSuccess,
  nextFollowAction,
  type FollowState,
} from '../projectFollow';

function summary(documentId: string, projectId: string): ProjectSummary {
  return {
    project_id: projectId,
    document_id: documentId,
    title: documentId,
    updated_at: '2026-08-23T00:00:00Z',
    latest_bundle: null,
  };
}

function context(documentId: string, title: string | null = null): HostProjectContext {
  return { documentId, title };
}

const PROJECTS: readonly ProjectSummary[] = [
  summary('doc-funk', 'p-funk'),
  summary('doc-jazz', 'p-jazz'),
];

describe('nextFollowAction', () => {
  it('does nothing without host context (standalone browser / old app)', () => {
    const action = nextFollowAction({
      state: INITIAL_FOLLOW_STATE,
      context: null,
      projects: PROJECTS,
      ensurePending: false,
    });
    expect(action).toEqual({ kind: 'none', state: INITIAL_FOLLOW_STATE });
  });

  it('defers while the listing is unavailable, then follows once it loads', () => {
    const deferred = nextFollowAction({
      state: INITIAL_FOLLOW_STATE,
      context: context('doc-funk'),
      projects: null,
      ensurePending: false,
    });
    expect(deferred.kind).toBe('none');
    // Same inputs with data — the effect re-evaluates and now navigates.
    const followed = nextFollowAction({
      state: deferred.state,
      context: context('doc-funk'),
      projects: PROJECTS,
      ensurePending: false,
    });
    expect(followed).toMatchObject({ kind: 'navigate', projectId: 'p-funk' });
  });

  it('navigates to the matching project and marks the documentId handled', () => {
    const action = nextFollowAction({
      state: INITIAL_FOLLOW_STATE,
      context: context('doc-funk'),
      projects: PROJECTS,
      ensurePending: false,
    });
    expect(action).toMatchObject({ kind: 'navigate', projectId: 'p-funk' });
    expect(action.state.handledDocumentId).toBe('doc-funk');
  });

  it('never re-navigates for an unchanged documentId (manual browsing is not hijacked)', () => {
    const handled: FollowState = { handledDocumentId: 'doc-funk', ensureAttempted: [] };
    // Periodic context reposts and a refetched (new-reference) listing both
    // land here while the user browses other projects inside the embed.
    const action = nextFollowAction({
      state: handled,
      context: context('doc-funk'),
      projects: [...PROJECTS],
      ensurePending: false,
    });
    expect(action).toEqual({ kind: 'none', state: handled });
  });

  it('a title-only change never re-triggers the follow', () => {
    const handled: FollowState = { handledDocumentId: 'doc-funk', ensureAttempted: [] };
    const action = nextFollowAction({
      state: handled,
      context: context('doc-funk', 'Renamed In App'),
      projects: PROJECTS,
      ensurePending: false,
    });
    expect(action.kind).toBe('none');
  });

  it('follows a host-side project switch, and re-follows on switching back', () => {
    const afterA = nextFollowAction({
      state: INITIAL_FOLLOW_STATE,
      context: context('doc-funk'),
      projects: PROJECTS,
      ensurePending: false,
    });
    const afterB = nextFollowAction({
      state: afterA.state,
      context: context('doc-jazz'),
      projects: PROJECTS,
      ensurePending: false,
    });
    expect(afterB).toMatchObject({ kind: 'navigate', projectId: 'p-jazz' });
    // The host switching BACK outranks whatever the user browsed to meanwhile.
    const backToA = nextFollowAction({
      state: afterB.state,
      context: context('doc-funk'),
      projects: PROJECTS,
      ensurePending: false,
    });
    expect(backToA).toMatchObject({ kind: 'navigate', projectId: 'p-funk' });
  });

  it('requests exactly one ensure (with the title) for an unsynced project', () => {
    const action = nextFollowAction({
      state: INITIAL_FOLLOW_STATE,
      context: context('doc-new', 'Funk Beats'),
      projects: PROJECTS,
      ensurePending: false,
    });
    expect(action).toMatchObject({
      kind: 'ensure',
      documentId: 'doc-new',
      title: 'Funk Beats',
    });
    expect(action.state.ensureAttempted).toEqual(['doc-new']);
    expect(action.state.handledDocumentId).toBeNull();
  });

  it('stays quiet while an ensure is in flight', () => {
    const attempted: FollowState = { handledDocumentId: null, ensureAttempted: ['doc-new'] };
    const action = nextFollowAction({
      state: attempted,
      context: context('doc-new'),
      projects: PROJECTS,
      ensurePending: true,
    });
    expect(action.kind).toBe('none');
  });

  it('a failed ensure never loops — the documentId is not retried', () => {
    // The attempt was recorded when dispatched; the mutation failed (429 at
    // the project limit, or a network error), so the row never appeared.
    const attempted: FollowState = { handledDocumentId: null, ensureAttempted: ['doc-new'] };
    const action = nextFollowAction({
      state: attempted,
      context: context('doc-new'),
      projects: PROJECTS,
      ensurePending: false,
    });
    expect(action).toEqual({ kind: 'none', state: attempted });
  });

  it('an attempted documentId whose row later appears (a push landed) is followed', () => {
    const attempted: FollowState = { handledDocumentId: null, ensureAttempted: ['doc-new'] };
    const action = nextFollowAction({
      state: attempted,
      context: context('doc-new'),
      projects: [...PROJECTS, summary('doc-new', 'p-new')],
      ensurePending: false,
    });
    expect(action).toMatchObject({ kind: 'navigate', projectId: 'p-new' });
  });
});

describe('afterEnsureSuccess', () => {
  it('navigates and marks handled when the host is still on the ensured project', () => {
    const state: FollowState = { handledDocumentId: null, ensureAttempted: ['doc-new'] };
    const result = afterEnsureSuccess(state, 'doc-new', 'doc-new');
    expect(result.navigate).toBe(true);
    expect(result.state.handledDocumentId).toBe('doc-new');
    expect(result.state.ensureAttempted).toEqual(['doc-new']);
  });

  it('does NOT navigate when the host switched projects mid-ensure', () => {
    const state: FollowState = { handledDocumentId: null, ensureAttempted: ['doc-new'] };
    const result = afterEnsureSuccess(state, 'doc-new', 'doc-jazz');
    expect(result.navigate).toBe(false);
    expect(result.state).toBe(state);
  });

  it('does NOT navigate when the host context vanished mid-ensure', () => {
    const state: FollowState = { handledDocumentId: null, ensureAttempted: ['doc-new'] };
    const result = afterEnsureSuccess(state, 'doc-new', null);
    expect(result.navigate).toBe(false);
  });
});
