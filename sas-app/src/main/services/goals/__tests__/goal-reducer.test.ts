/**
 * @jest-environment node
 *
 * S-388: the goal reducer is PURE (events → head). Same events → same head; every transition the
 * log can hold folds as documented; the clause diff is stable.
 */
import { describe, it, expect } from '@jest/globals';
import type { GoalEventRecord } from '../../../../shared/types/goal-ledger.types';
import {
  applyGoalEvent,
  computeClauseDiff,
  foldGoalEvents,
  foldProjectEvents,
  headBlockers,
  headOutcome,
  headPinnedCheckpoints,
  openClaims,
} from '../goal-reducer';
import { canonicalJson } from '../canonical-json';

let seq = 0;
function ev(kind: string, payload: unknown, goalId = 'g1'): GoalEventRecord {
  seq += 1;
  return {
    seq,
    goalId,
    projectId: 'p1',
    kind,
    payload,
    participantId: null,
    provenance: 'cli',
    actor: null,
    runId: null,
    source: 'local',
    createdAt: `2026-10-25T00:00:${String(seq).padStart(2, '0')}.000Z`,
  };
}

const OUTCOME_A = { version: 'outcome-1', clauses: [{ id: 'c1', kind: 'tempo', mode: 'required', value: 120 }, { kind: 'bars', value: 4 }] };
const OUTCOME_B = { version: 'outcome-1', clauses: [{ id: 'c1', kind: 'tempo', mode: 'required', value: 124 }, { kind: 'key', value: 'C:min' }] };

describe('goal reducer', () => {
  it('goal.created starts the head; nothing before it folds', () => {
    seq = 0;
    expect(applyGoalEvent(null, ev('goal.updated', { title: 'x' }))).toBeNull();
    seq = 0;
    const state = foldGoalEvents([
      ev('goal.created', { title: 'Hit harder', brief: 'make the chorus hit harder', origin: 'cli', status: 'active', outcome: OUTCOME_A }),
    ]);
    expect(state?.head).toMatchObject({
      id: 'g1',
      projectId: 'p1',
      title: 'Hit harder',
      brief: 'make the chorus hit harder',
      origin: 'cli',
      status: 'active',
      outcomeVersion: 1,
      headSeq: 1,
      createdAt: '2026-10-25T00:00:01.000Z',
      updatedAt: '2026-10-25T00:00:01.000Z',
    });
    expect(state?.head.outcomeJson).toBe(canonicalJson(OUTCOME_A));
  });

  it('folds title, outcome revisions, park, blockers, abandon and claims', () => {
    seq = 0;
    const events = [
      ev('goal.created', { title: 'T', brief: 'B', origin: 'chat', status: 'active' }),
      ev('scope.claimed', { scopeKind: 'scene', scopeId: 's1', mode: 'shared' }),
      ev('scope.claimed', { scopeKind: 'scene', scopeId: 's2', mode: 'exclusive' }),
      ev('goal.updated', { title: 'T2' }),
      ev('outcome.revised', { outcome: OUTCOME_A, thresholdsVersion: 'thresholds-v1', diff: {} }),
      ev('outcome.revised', { outcome: OUTCOME_B, diff: {} }),
      ev('blocker.set', { kind: 'missing_plugin', detail: 'no sax' }),
      ev('blocker.set', { kind: 'consent_pending', detail: 'download' }),
      ev('blocker.cleared', { kind: 'missing_plugin' }),
      ev('decision.recorded', { choice: 'x', why: 'y' }),
      ev('scope.released', { scopeKind: 'scene', scopeId: 's1' }),
      ev('goal.parked', { note: 'stopped at bar 3', checkpointId: 'cp-2' }),
      ev('goal.parked', { note: 'again', checkpointId: 'cp-1' }),
    ];
    const state = foldGoalEvents(events);
    expect(state).not.toBeNull();
    if (!state) return;
    expect(state.head.title).toBe('T2');
    expect(state.head.outcomeVersion).toBe(2);
    expect(state.head.thresholdsVersion).toBe('thresholds-v1');
    expect(headOutcome(state.head)).toEqual(OUTCOME_B);
    expect(headBlockers(state.head)).toEqual([{ kind: 'consent_pending', detail: 'download' }]);
    expect(state.head.status).toBe('paused');
    expect(state.head.statusReason).toBe('parked');
    expect(state.head.parkNote).toBe('again');
    expect(headPinnedCheckpoints(state.head)).toEqual(['cp-1', 'cp-2']);
    expect(state.head.headSeq).toBe(13);
    expect(openClaims(state).map((c) => [c.scopeId, c.mode])).toEqual([['s2', 'exclusive']]);
    expect(state.claims.find((c) => c.scopeId === 's1')?.releasedAt).toBe('2026-10-25T00:00:11.000Z');

    const abandoned = applyGoalEvent(state, ev('goal.abandoned', { reason: 'user went another way' }));
    expect(abandoned?.head.status).toBe('abandoned');
    expect(abandoned?.head.statusReason).toBe('user went another way');
    expect(abandoned && openClaims(abandoned)).toEqual([]);
  });

  it('a blocker moves active → blocked and clearing the last one returns to active', () => {
    seq = 0;
    const base = foldGoalEvents([ev('goal.created', { title: 'T', brief: 'B', origin: 'cli', status: 'active' })]);
    const blocked = applyGoalEvent(base, ev('blocker.set', { kind: 'quota', detail: 'out of credits' }));
    expect(blocked?.head).toMatchObject({ status: 'blocked', statusReason: 'quota' });
    const cleared = applyGoalEvent(blocked, ev('blocker.cleared', { kind: 'quota' }));
    expect(cleared?.head).toMatchObject({ status: 'active', statusReason: null });
    // A paused goal records the blocker but stays paused.
    const paused = applyGoalEvent(base, ev('goal.parked', { note: 'n' }));
    const pausedBlocked = applyGoalEvent(paused, ev('blocker.set', { kind: 'quota', detail: 'x' }));
    expect(pausedBlocked?.head.status).toBe('paused');
  });

  it('re-claiming a held scene in another mode releases the old claim and opens a new one', () => {
    seq = 0;
    const state = foldGoalEvents([
      ev('goal.created', { title: 'T', brief: 'B', origin: 'cli', status: 'active' }),
      ev('scope.claimed', { scopeKind: 'scene', scopeId: 's1', mode: 'shared' }),
      ev('scope.claimed', { scopeKind: 'scene', scopeId: 's1', mode: 'shared' }),
      ev('scope.claimed', { scopeKind: 'scene', scopeId: 's1', mode: 'exclusive' }),
    ]);
    expect(state?.claims.map((c) => [c.claimedSeq, c.mode, c.releasedAt !== null])).toEqual([
      [2, 'shared', true],
      [4, 'exclusive', false],
    ]);
  });

  it('unknown kinds advance head_seq only; a duplicate goal.created never resets the goal', () => {
    seq = 0;
    const state = foldGoalEvents([
      ev('goal.created', { title: 'T', brief: 'B', origin: 'cli', status: 'active' }),
      ev('run.started', { runId: 'r1' }),
      ev('goal.created', { title: 'other', brief: 'other', origin: 'cli', status: 'proposed' }),
    ]);
    expect(state?.head).toMatchObject({ title: 'T', status: 'active', headSeq: 2 });
  });

  it('is deterministic and order-independent in its input (sorted by seq)', () => {
    seq = 0;
    const events = [
      ev('goal.created', { title: 'T', brief: 'B', origin: 'cli', status: 'active' }),
      ev('scope.claimed', { scopeKind: 'scene', scopeId: 'b', mode: 'shared' }),
      ev('scope.claimed', { scopeKind: 'scene', scopeId: 'a', mode: 'shared' }),
      ev('goal.updated', { title: 'U' }),
    ];
    const forward = canonicalJson(foldGoalEvents(events));
    const shuffled = canonicalJson(foldGoalEvents([events[3], events[1], events[0], events[2]]));
    expect(shuffled).toBe(forward);
    expect(canonicalJson(foldGoalEvents(events))).toBe(forward);
  });

  it('foldProjectEvents keys goals by id', () => {
    seq = 0;
    const out = foldProjectEvents([
      ev('goal.created', { title: 'B', brief: 'b', origin: 'cli', status: 'active' }, 'gb'),
      ev('goal.created', { title: 'A', brief: 'a', origin: 'cli', status: 'proposed' }, 'ga'),
      ev('goal.activated', {}, 'ga'),
    ]);
    expect([...out.keys()]).toEqual(['ga', 'gb']);
    expect(out.get('ga')?.head.status).toBe('active');
  });
});

describe('computeClauseDiff', () => {
  it('matches id-carrying clauses by id (changed) and the rest by content', () => {
    expect(computeClauseDiff(OUTCOME_A, OUTCOME_B)).toEqual({
      added: [{ kind: 'key', value: 'C:min' }],
      removed: [{ kind: 'bars', value: 4 }],
      changed: [{ id: 'c1', from: OUTCOME_A.clauses[0], to: OUTCOME_B.clauses[0] }],
    });
  });

  it('a first outcome is all additions; an identical one is no diff', () => {
    expect(computeClauseDiff(null, OUTCOME_A)).toEqual({ added: OUTCOME_A.clauses, removed: [], changed: [] });
    expect(computeClauseDiff(OUTCOME_A, { version: 'outcome-1', clauses: [...OUTCOME_A.clauses].reverse() })).toEqual({
      added: [],
      removed: [],
      changed: [],
    });
  });
});

describe('canonicalJson', () => {
  it('sorts keys recursively and drops undefined members', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
  });
});
