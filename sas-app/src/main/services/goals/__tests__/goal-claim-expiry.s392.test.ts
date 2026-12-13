/**
 * @jest-environment node
 *
 * S-392 addendum (S-388 D11), against a REAL in-memory SQLite with the goal ledger:
 *   - an achieved goal's claims still hold for ACHIEVED_CLAIM_HOLD_MS after its last `goal.achieved`;
 *   - then the sweep releases them as `scope.released` goal events (system actor), so `goal_rebuild` reproduces the
 *     heads and claim rows byte for byte;
 *   - per project, and a DB without the ledger is a no-op;
 *   - goal-pinned checkpoints are read for the history prune's pin seam.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import { createTestDatabase, seedProject, seedScene } from '../../../../test/helpers/create-test-database';
import { createGoalLedgerTestDb, sequentialIds } from '../../../../test/helpers/goal-ledger-fixtures';
import { GoalLedgerStore } from '../goal-store';
import { abandonGoal, activateGoal, createGoal, loadBriefingSnapshot, type GoalContext } from '../goal-operations';
import { buildGoalBriefing } from '../goal-briefing';
import { MemoryStore } from '../memory-store';
import {
  ACHIEVED_CLAIM_HOLD_MS,
  ACHIEVED_HOLD_EXPIRED_REASON,
  achievedHoldActive,
  planExpiredAchievedReleases,
  releaseExpiredAchievedClaims,
  sweepExpiredAchievedClaims,
} from '../goal-claim-expiry';
import { SYSTEM_ACTOR } from '../../../../shared/types/actor';

const T0 = Date.parse('2026-10-25T00:00:00.000Z');
let nowMs = T0;
const clock = (): string => new Date(nowMs).toISOString();

let db: Database.Database;
let store: GoalLedgerStore;
let p1: string;
let p2: string;
const ids = sequentialIds('goal');

function ctxFor(projectId: string): GoalContext {
  return { store, projectId, participantId: null, provenance: 'cli', newId: ids };
}

function snapshot(projectId: string): string {
  const goals = db.prepare(`SELECT * FROM goals WHERE project_id = ? ORDER BY id`).all(projectId);
  const claims = db
    .prepare(`SELECT * FROM goal_scope_claims WHERE project_id = ? ORDER BY goal_id, claimed_seq, scope_kind, scope_id`)
    .all(projectId);
  return JSON.stringify({ goals, claims });
}

function achieve(projectId: string, goalId: string): void {
  store.appendEvent({ projectId, goalId, kind: 'goal.achieved', payload: { reason: 'verified' }, provenance: 'system' });
}

function openClaims(projectId: string, goalId: string): number {
  return store.claims(projectId, goalId, { openOnly: true }).length;
}

beforeEach(async () => {
  nowMs = T0;
  db = await createGoalLedgerTestDb();
  store = new GoalLedgerStore({ db, now: clock });
  p1 = seedProject(db, { name: 'One' }).id;
  p2 = seedProject(db, { name: 'Two' }).id;
});
afterEach(() => {
  db.close();
});

describe('achieved goals hold their claims, then release them (S-392)', () => {
  it('the hold is 24 h', () => {
    expect(ACHIEVED_CLAIM_HOLD_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('inside the hold an achieved goal\'s claim stays open but SHARED (never blocks); after it, the sweep releases it', () => {
    const scene = seedScene(db, p1).id;
    const a = createGoal(ctxFor(p1), { brief: 'a', origin: 'cli', scenes: [scene], claimMode: 'exclusive' }).state.head;
    achieve(p1, a.id);
    expect(achievedHoldActive(store, store.requireHead(p1, a.id), clock())).toBe(true);

    nowMs = T0 + ACHIEVED_CLAIM_HOLD_MS - 60_000;
    // mgmt ruling: shared, not exclusive — a new goal takes the scene (even exclusively) and is told who finished there.
    const b = createGoal(ctxFor(p1), { brief: 'b', origin: 'cli', scenes: [scene], claimMode: 'exclusive' }).state.head;
    expect(buildGoalBriefing(loadBriefingSnapshot(ctxFor(p1), new MemoryStore(store), b))).toContain(
      `recently achieved by goal ${a.id} ("a") on scene:${scene}`
    );
    abandonGoal(ctxFor(p1), store.requireHead(p1, b.id), 'test: free the scene for the rest of this case');
    expect(sweepExpiredAchievedClaims(db, { now: clock })).toEqual([]);
    expect(openClaims(p1, a.id)).toBe(1);

    nowMs = T0 + ACHIEVED_CLAIM_HOLD_MS + 1;
    // Past the hold the claim no longer excludes, even before a sweep ran.
    expect(achievedHoldActive(store, store.requireHead(p1, a.id), clock())).toBe(false);
    const released = sweepExpiredAchievedClaims(db, { now: clock });
    expect(released).toEqual([{ projectId: p1, goalId: a.id, scopeKind: 'scene', scopeId: scene, headSeq: expect.any(Number) }]);
    expect(openClaims(p1, a.id)).toBe(0);
    const [rel] = store.events(p1, a.id, { kinds: ['scope.released'] });
    expect(rel).toMatchObject({ payload: { scopeKind: 'scene', scopeId: scene, reason: ACHIEVED_HOLD_EXPIRED_REASON }, provenance: 'system' });
    expect(JSON.stringify(rel)).toContain(SYSTEM_ACTOR.participantId);
    expect(store.requireHead(p1, a.id).status).toBe('achieved');
    expect(() => createGoal(ctxFor(p1), { brief: 'c', origin: 'cli', scenes: [scene], claimMode: 'exclusive' })).not.toThrow();
    // A second sweep finds nothing.
    expect(sweepExpiredAchievedClaims(db, { now: clock })).toEqual([]);
  });

  it('goal_rebuild reproduces the heads and claim rows byte for byte after a release', () => {
    const s1 = seedScene(db, p1).id;
    const s2 = seedScene(db, p1).id;
    const a = createGoal(ctxFor(p1), { brief: 'a', origin: 'cli', scenes: [s1, s2] }).state.head;
    achieve(p1, a.id);
    nowMs = T0 + ACHIEVED_CLAIM_HOLD_MS + 5_000;
    expect(releaseExpiredAchievedClaims(store, p1)).toHaveLength(2);
    const before = snapshot(p1);
    const report = store.rebuild(p1);
    expect(report.changedGoalIds).toEqual([]);
    expect(snapshot(p1)).toBe(before);
  });

  it('the hold runs from the LAST goal.achieved; a re-activated goal keeps its claims', () => {
    const s1 = seedScene(db, p1).id;
    const a = createGoal(ctxFor(p1), { brief: 'a', origin: 'cli', scenes: [s1] }).state.head;
    achieve(p1, a.id);
    nowMs = T0 + ACHIEVED_CLAIM_HOLD_MS / 2;
    activateGoal(ctxFor(p1), store.requireHead(p1, a.id));
    achieve(p1, a.id);
    nowMs = T0 + ACHIEVED_CLAIM_HOLD_MS + 1; // past the first achievement, inside the second's hold
    expect(planExpiredAchievedReleases(store, p1, clock())).toEqual([]);
    const b = createGoal(ctxFor(p1), { brief: 'b', origin: 'cli', scenes: [seedScene(db, p1).id] }).state.head;
    activateGoal(ctxFor(p1), store.requireHead(p1, a.id));
    nowMs = T0 + 3 * ACHIEVED_CLAIM_HOLD_MS;
    expect(planExpiredAchievedReleases(store, p1, clock())).toEqual([]); // active again: holds as any active goal
    expect(openClaims(p1, a.id)).toBe(1);
    expect(openClaims(p1, b.id)).toBe(1);
  });

  it('sweeps per project: an expired hold in one project, a live one in another', () => {
    const a = createGoal(ctxFor(p1), { brief: 'a', origin: 'cli', scenes: [seedScene(db, p1).id] }).state.head;
    achieve(p1, a.id);
    nowMs = T0 + ACHIEVED_CLAIM_HOLD_MS + 1;
    const b = createGoal(ctxFor(p2), { brief: 'b', origin: 'cli', scenes: [seedScene(db, p2).id] }).state.head;
    achieve(p2, b.id);
    const released = sweepExpiredAchievedClaims(db, { now: clock });
    expect(released.map((r) => r.projectId)).toEqual([p1]);
    expect(openClaims(p2, b.id)).toBe(1);
  });

  it('a database without the goal ledger is a no-op', async () => {
    const bare = await createTestDatabase();
    expect(sweepExpiredAchievedClaims(bare)).toEqual([]);
    bare.close();
  });
});
