/**
 * @jest-environment node
 *
 * S-388: the goal ledger store + rules against a REAL in-memory SQLite (the frozen v1 schema plus the production
 * goal-ledger-schema, see goal-ledger-fixtures): appends re-fold the head, `rebuild` reproduces every head and claim
 * row byte for byte, two projects never see each other's goals, claims and resolution follow the
 * design (explicit → the single goal claiming the active scene → ambiguity, never guessed).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import { seedProject, seedScene, seedTrack } from '../../../../test/helpers/create-test-database';
import { createGoalLedgerTestDb, fixedClock, sequentialIds } from '../../../../test/helpers/goal-ledger-fixtures';
import { GoalLedgerError, GoalLedgerStore, goalLedgerTablesExist } from '../goal-store';
import {
  abandonGoal,
  activateGoal,
  createGoal,
  deriveTitle,
  parkGoal,
  recordDecision,
  resolveCurrentGoal,
  resolveGoalRef,
  updateGoal,
  type GoalContext,
} from '../goal-operations';

let db: Database.Database;
let store: GoalLedgerStore;
let p1: string;
let p2: string;

let idSources: Map<string, () => string>;

/** A context for `projectId`; goal ids come from one sequence per project (or `ids`). */
function ctxFor(projectId: string, ids?: () => string): GoalContext {
  let newId = ids ?? idSources.get(projectId);
  if (!newId) {
    newId = sequentialIds(`goal-${projectId}`);
    idSources.set(projectId, newId);
  }
  return { store, projectId, participantId: null, provenance: 'cli', newId };
}

function snapshotRows(projectId: string): string {
  const goals = db.prepare(`SELECT * FROM goals WHERE project_id = ? ORDER BY id`).all(projectId);
  const claims = db
    .prepare(`SELECT * FROM goal_scope_claims WHERE project_id = ? ORDER BY goal_id, claimed_seq, scope_kind, scope_id`)
    .all(projectId);
  return JSON.stringify({ goals, claims });
}

beforeEach(async () => {
  idSources = new Map();
  db = await createGoalLedgerTestDb();
  store = new GoalLedgerStore({ db, now: fixedClock() });
  p1 = seedProject(db, { name: 'One' }).id;
  p2 = seedProject(db, { name: 'Two' }).id;
});
afterEach(() => {
  db.close();
});

describe('the goal ledger tables (096 level)', () => {
  it('the four tables exist', () => {
    expect(goalLedgerTablesExist(db)).toBe(true);
  });

  it('memories: a goal scope needs a goal id and the others refuse one', () => {
    const insert = (scope: string, goalId: string | null): void => {
      db.prepare(
        `INSERT INTO memories (id, project_id, scope, goal_id, kind, statement, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'fact', 's', 'user_said', 't', 't')`
      ).run(`${scope}-${goalId ?? 'none'}`, p1, scope, goalId);
    };
    expect(() => insert('goal', null)).toThrow();
    expect(() => insert('project', 'g')).toThrow();
    expect(() => insert('project', null)).not.toThrow();
  });

  it('rows cascade with their project', () => {
    createGoal(ctxFor(p1), { brief: 'b', origin: 'cli' });
    db.prepare(`DELETE FROM projects WHERE id = ?`).run(p1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM goals`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM goal_events`).get()).toEqual({ n: 0 });
  });
});

describe('createGoal', () => {
  it('records goal.created + goal.activated and the head says active', () => {
    const out = createGoal(ctxFor(p1), { brief: 'make the chorus hit harder\nkeep the loop', origin: 'cli' });
    expect(out.state.head).toMatchObject({ title: 'make the chorus hit harder', brief: 'make the chorus hit harder\nkeep the loop', status: 'active', origin: 'cli' });
    expect(out.events.map((e) => e.kind)).toEqual(['goal.created', 'goal.activated']);
    expect(out.events.every((e) => e.provenance === 'cli' && e.participantId === null && e.source === 'local')).toBe(true);
  });

  it('ui-inferred and activate:false create proposed goals, which cannot claim scenes', () => {
    const scene = seedScene(db, p1).id;
    expect(createGoal(ctxFor(p1), { brief: 'b', origin: 'ui-inferred' }).state.head.status).toBe('proposed');
    expect(createGoal(ctxFor(p1), { brief: 'b', origin: 'cli', activate: false }).state.head.status).toBe('proposed');
    expect(() => createGoal(ctxFor(p1), { brief: 'b', origin: 'ui-inferred', scenes: [scene] })).toThrow(GoalLedgerError);
  });

  it('refuses an empty brief, a malformed outcome, a scene of another project, and a third nesting level', () => {
    const otherScene = seedScene(db, p2).id;
    expect(() => createGoal(ctxFor(p1), { brief: '  ', origin: 'cli' })).toThrow(/brief/);
    expect(() => createGoal(ctxFor(p1), { brief: 'b', origin: 'cli', outcome: { clauses: [] } })).toThrow(/outcome/);
    expect(() => createGoal(ctxFor(p1), { brief: 'b', origin: 'cli', scenes: [otherScene] })).toThrow(/No scene/);
    const ids = sequentialIds('n');
    const top = createGoal(ctxFor(p1, ids), { brief: 'top', origin: 'cli' }).state.head;
    const child = createGoal(ctxFor(p1, ids), { brief: 'child', origin: 'cli', parentGoalId: top.id }).state.head;
    expect(child.parentGoalId).toBe(top.id);
    expect(() => createGoal(ctxFor(p1, ids), { brief: 'grandchild', origin: 'cli', parentGoalId: child.id })).toThrow(/two deep/);
  });

  it('derives a title from the first non-empty line, cut to 80 characters', () => {
    expect(deriveTitle('\n\n  first   line \nsecond')).toBe('first line');
    expect([...deriveTitle('x'.repeat(200))].length).toBe(80);
  });
});

describe('claims', () => {
  it('an exclusive claim excludes others; shared claims coexist; abandoning releases', () => {
    const scene = seedScene(db, p1).id;
    const ids = sequentialIds('c');
    const a = createGoal(ctxFor(p1, ids), { brief: 'a', origin: 'cli', scenes: [scene], claimMode: 'exclusive' }).state.head;
    expect(() => createGoal(ctxFor(p1, ids), { brief: 'b', origin: 'cli', scenes: [scene] })).toThrow(/exclusively/);
    abandonGoal(ctxFor(p1, ids), store.requireHead(p1, a.id), 'dropped');
    const b = createGoal(ctxFor(p1, ids), { brief: 'b', origin: 'cli', scenes: [scene] }).state.head;
    const c = createGoal(ctxFor(p1, ids), { brief: 'c', origin: 'cli', scenes: [scene] }).state.head;
    expect(store.openClaimsOnScope(p1, 'scene', scene).map((x) => x.goalId).sort()).toEqual([b.id, c.id].sort());
    expect(() => updateGoal(ctxFor(p1, ids), store.requireHead(p1, b.id), { claimMode: 'exclusive' })).toThrow(/claimed/);
  });

  it('updateGoal --scenes replaces the claimed set', () => {
    const s1 = seedScene(db, p1).id;
    const s2 = seedScene(db, p1).id;
    const g = createGoal(ctxFor(p1), { brief: 'g', origin: 'cli', scenes: [s1] }).state.head;
    const out = updateGoal(ctxFor(p1), g, { scenes: [s2] });
    expect(out.fields).toEqual(['claims']);
    expect(store.claims(p1, g.id, { openOnly: true }).map((c) => c.scopeId)).toEqual([s2]);
    expect(store.claims(p1, g.id).length).toBe(2);
  });
});

describe('update / activate / park / abandon / decide', () => {
  it('logs outcome revisions with the clause diff and bumps outcome_version', () => {
    const g = createGoal(ctxFor(p1), { brief: 'g', origin: 'cli', outcome: { version: 'outcome-1', clauses: [{ kind: 'bars', value: 4 }] } }).state.head;
    expect(g.outcomeVersion).toBe(1);
    const out = updateGoal(ctxFor(p1), g, { outcome: { version: 'outcome-1', clauses: [{ kind: 'bars', value: 8 }] }, thresholdsVersion: 'thresholds-v1' });
    expect(out.state.head).toMatchObject({ outcomeVersion: 2, thresholdsVersion: 'thresholds-v1' });
    const [revised] = store.events(p1, g.id, { kinds: ['outcome.revised'] });
    expect(revised.payload).toMatchObject({ diff: { added: [{ kind: 'bars', value: 8 }], removed: [{ kind: 'bars', value: 4 }], changed: [] } });
    expect(() => updateGoal(ctxFor(p1), out.state.head, {})).toThrow(/Nothing to change/);
    // Re-sending the same outcome (its keys in any order) is not a revision.
    expect(() =>
      updateGoal(ctxFor(p1), out.state.head, { outcome: { clauses: [{ value: 8, kind: 'bars' }], version: 'outcome-1' }, thresholdsVersion: 'thresholds-v1' })
    ).toThrow(/Nothing to change/);
  });

  it('park needs a note, pins a checkpoint of this project and snapshots claimed scenes + tracks', () => {
    const scene = seedScene(db, p1).id;
    const track = seedTrack(db, { project_id: p1, scene_id: scene }).id;
    seedTrack(db, { project_id: p2, scene_id: scene }); // same scene id in another project: never seen
    db.prepare(
      `INSERT INTO checkpoints (id, name, project_id, created_at, created_by, expires_at, db_snapshot_json, engine_snapshot_json)
       VALUES ('cp1', 'cp', ?, 't', 'agent', 't', '{}', '{}')`
    ).run(p1);
    const g = createGoal(ctxFor(p1), { brief: 'g', origin: 'cli', scenes: [scene] }).state.head;
    expect(() => parkGoal(ctxFor(p1), g, { note: ' ' })).toThrow(/note/);
    expect(() => parkGoal(ctxFor(p1), g, { note: 'n', checkpointId: 'nope' })).toThrow(/checkpoint/);
    const parked = parkGoal(ctxFor(p1), g, { note: 'stopped at bar 3', checkpointId: 'cp1' });
    expect(parked.state.head).toMatchObject({ status: 'paused', parkNote: 'stopped at bar 3', pinnedCheckpointIdsJson: '["cp1"]' });
    expect(parked.events[0].payload).toMatchObject({ endSnapshot: { goalEventSeq: g.headSeq, sceneIds: [scene], trackIds: [track] } });
    const reactivated = activateGoal(ctxFor(p1), parked.state.head);
    expect(reactivated.previousStatus).toBe('paused');
    expect(reactivated.state.head.status).toBe('active');
  });

  it('abandon needs a reason and is refused twice; a proposed goal cannot be parked', () => {
    const g = createGoal(ctxFor(p1), { brief: 'g', origin: 'cli' }).state.head;
    expect(() => abandonGoal(ctxFor(p1), g, '')).toThrow(/reason/);
    const out = abandonGoal(ctxFor(p1), g, 'nope');
    expect(() => abandonGoal(ctxFor(p1), out.state.head, 'again')).toThrow(/already/);
    const proposed = createGoal(ctxFor(p1, sequentialIds('pp')), { brief: 'p', origin: 'ui-inferred' }).state.head;
    expect(() => parkGoal(ctxFor(p1), proposed, { note: 'n' })).toThrow(/cannot be parked/);
  });

  it('decisions land in the log and move head_seq', () => {
    const g = createGoal(ctxFor(p1), { brief: 'g', origin: 'cli' }).state.head;
    const out = recordDecision(ctxFor(p1), g, { choice: 'brass', why: 'closest', alternatives: ['flute', ' '], by: 'agent' });
    expect(out.events[0].payload).toEqual({ choice: 'brass', why: 'closest', alternatives: ['flute'], evidence: [], by: 'agent' });
    expect(out.state.head.headSeq).toBe(out.events[0].seq);
    expect(() => recordDecision(ctxFor(p1), g, { choice: '', why: 'x', by: 'a' })).toThrow();
  });

  it('a non-creating event for an unknown goal is refused', () => {
    expect(() => store.appendEvent({ projectId: p1, goalId: 'ghost', kind: 'verdict.recorded', payload: {} })).toThrow(/No goal/);
  });
});

describe('project scoping', () => {
  it('two projects never see each other’s goals, claims, events or activations', () => {
    const scene = seedScene(db, p1).id;
    const g1 = createGoal(ctxFor(p1), { brief: 'one', origin: 'cli', scenes: [scene] }).state.head;
    const g2 = createGoal(ctxFor(p2), { brief: 'two', origin: 'cli' }).state.head;
    expect(store.listHeads(p1).map((h) => h.id)).toEqual([g1.id]);
    expect(store.listHeads(p2).map((h) => h.id)).toEqual([g2.id]);
    expect(store.getHead(p2, g1.id)).toBeNull();
    expect(store.events(p2, g1.id)).toEqual([]);
    expect(store.openClaimsOnScope(p2, 'scene', scene)).toEqual([]);
    expect(store.latestActivatedGoalId(p1, null)).toBe(g1.id);
    expect(store.latestActivatedGoalId(p2, null)).toBe(g2.id);
    expect(() => activateGoal(ctxFor(p2), g1)).toThrow(/No goal/);
    expect(resolveGoalRef(ctxFor(p2), g1.id).kind).toBe('not_found');
  });
});

describe('rebuild', () => {
  it('reproduces every head and claim row byte for byte, and is idempotent', () => {
    const s1 = seedScene(db, p1).id;
    const s2 = seedScene(db, p1).id;
    const ctx = ctxFor(p1);
    const a = createGoal(ctx, { brief: 'a', origin: 'cli', scenes: [s1], outcome: { version: 'outcome-1', clauses: [{ kind: 'tempo', value: 120 }] } }).state.head;
    const b = createGoal(ctx, { brief: 'b', origin: 'chat', parentGoalId: a.id }).state.head;
    updateGoal(ctx, store.requireHead(p1, a.id), { scenes: [s2], claimMode: 'exclusive', blocker: { kind: 'missing_plugin', detail: 'sax' } });
    recordDecision(ctx, store.requireHead(p1, b.id), { choice: 'c', why: 'w', by: 'agent' });
    parkGoal(ctx, store.requireHead(p1, b.id), { note: 'later' });
    createGoal(ctxFor(p2), { brief: 'other project', origin: 'cli' });

    const before = snapshotRows(p1);
    const otherBefore = snapshotRows(p2);
    const report = store.rebuild(p1);
    expect(report).toEqual({ goalCount: 2, changedGoalIds: [], orphanHeadIds: [] });
    expect(snapshotRows(p1)).toBe(before);
    expect(store.rebuild(p1)).toEqual(report);
    expect(snapshotRows(p1)).toBe(before);
    expect(snapshotRows(p2)).toBe(otherBefore);
  });

  it('repairs a diverged head and removes a head with no log', () => {
    const g = createGoal(ctxFor(p1), { brief: 'g', origin: 'cli' }).state.head;
    const before = snapshotRows(p1);
    db.prepare(`UPDATE goals SET title = 'tampered', status = 'achieved' WHERE id = ? AND project_id = ?`).run(g.id, p1);
    db.prepare(
      `INSERT INTO goals (id, project_id, title, brief, origin, status, head_seq, created_at, updated_at)
       VALUES ('orphan', ?, 't', 'b', 'cli', 'active', 1, 't', 't')`
    ).run(p1);
    expect(store.rebuild(p1)).toEqual({ goalCount: 1, changedGoalIds: [g.id], orphanHeadIds: ['orphan'] });
    expect(snapshotRows(p1)).toBe(before);
  });
});

describe('resolveCurrentGoal', () => {
  it('explicit ref (id or unique prefix) wins; a short or shared prefix is not a guess', () => {
    const ctx = ctxFor(p1, sequentialIds('abcd'));
    const a = createGoal(ctx, { brief: 'a', origin: 'cli' }).state.head; // abcd-0001
    createGoal(ctx, { brief: 'b', origin: 'cli' }); // abcd-0002
    expect(resolveCurrentGoal(ctx, { ref: a.id, activeSceneId: null })).toMatchObject({ kind: 'resolved', via: 'explicit' });
    expect(resolveGoalRef(ctx, 'abcd-0001')).toMatchObject({ kind: 'resolved' });
    expect(resolveGoalRef(ctx, 'abcd-000')).toMatchObject({ kind: 'ambiguous' });
    expect(resolveGoalRef(ctx, 'abc')).toMatchObject({ kind: 'not_found' });
    expect(resolveGoalRef(ctx, 'abcd_%')).toMatchObject({ kind: 'not_found' }); // LIKE wildcards are literal
  });

  it('the participant’s last activation, while that goal is live', () => {
    const ctx = ctxFor(p1);
    const a = createGoal(ctx, { brief: 'a', origin: 'cli' }).state.head;
    const b = createGoal(ctx, { brief: 'b', origin: 'cli' }).state.head;
    expect(resolveCurrentGoal(ctx, { activeSceneId: null })).toMatchObject({ kind: 'resolved', via: 'activation', head: { id: b.id } });
    activateGoal(ctx, store.requireHead(p1, a.id));
    expect(resolveCurrentGoal(ctx, { activeSceneId: null })).toMatchObject({ kind: 'resolved', head: { id: a.id } });
  });

  it('else the single live goal claiming the active scene; two claimers or none → ambiguity with the two most recent', () => {
    const s1 = seedScene(db, p1).id;
    const s2 = seedScene(db, p1).id;
    const ctx = ctxFor(p1);
    const a = createGoal(ctx, { brief: 'a', origin: 'cli', scenes: [s1] }).state.head;
    const b = createGoal(ctx, { brief: 'b', origin: 'cli', scenes: [s2] }).state.head;
    parkGoal(ctx, store.requireHead(p1, b.id), { note: 'parked' }); // the last activation is no longer live
    // b is paused → the activation does not resolve; the scene rule does.
    expect(resolveCurrentGoal(ctx, { activeSceneId: s1 })).toMatchObject({ kind: 'resolved', via: 'scene', head: { id: a.id } });
    // s2's only claimer is paused: not live → ambiguity listing the two most recent live/paused goals.
    const res = resolveCurrentGoal(ctx, { activeSceneId: s2 });
    expect(res.kind).toBe('ambiguous');
    if (res.kind === 'ambiguous') expect(res.candidates.map((h) => h.id)).toEqual([b.id, a.id]);
    const c = createGoal(ctx, { brief: 'c', origin: 'cli', scenes: [s1] }).state.head;
    parkGoal(ctx, store.requireHead(p1, c.id), { note: 'x' });
    activateGoal(ctx, store.requireHead(p1, c.id));
    parkGoal(ctx, store.requireHead(p1, c.id), { note: 'y' });
    activateGoal(ctx, store.requireHead(p1, c.id));
    abandonGoal(ctx, store.requireHead(p1, c.id), 'gone'); // last activation now abandoned
    updateGoal(ctx, store.requireHead(p1, b.id), { title: 'b2' });
    activateGoal(ctxFor(p2), createGoal(ctxFor(p2), { brief: 'p2', origin: 'cli' }).state.head); // other project: irrelevant
    expect(resolveCurrentGoal(ctx, { activeSceneId: s1 })).toMatchObject({ kind: 'resolved', via: 'scene', head: { id: a.id } });
  });

  it('no goals in progress → none', () => {
    const ctx = ctxFor(p1);
    expect(resolveCurrentGoal(ctx, { activeSceneId: null })).toEqual({ kind: 'none' });
    const g = createGoal(ctx, { brief: 'g', origin: 'cli' }).state.head;
    abandonGoal(ctx, g, 'x');
    expect(resolveCurrentGoal(ctx, { activeSceneId: null })).toEqual({ kind: 'none' });
  });

  it('two live goals claiming the active scene → ambiguity, never a pick', () => {
    const s1 = seedScene(db, p1).id;
    const ctx = ctxFor(p1);
    const a = createGoal(ctx, { brief: 'a', origin: 'cli', scenes: [s1] }).state.head;
    const b = createGoal(ctx, { brief: 'b', origin: 'cli', scenes: [s1] }).state.head;
    // Make the activation rule fall through: the last activated goal (b) gets parked and re-claimed by none.
    parkGoal(ctx, store.requireHead(p1, b.id), { note: 'n' });
    activateGoal(ctx, store.requireHead(p1, a.id));
    parkGoal(ctx, store.requireHead(p1, a.id), { note: 'n' });
    // Both paused: no live claimer → ambiguous (candidates = the two most recent).
    expect(resolveCurrentGoal(ctx, { activeSceneId: s1 }).kind).toBe('ambiguous');
    // Directly: two live claimers.
    db.prepare(`UPDATE goals SET status = 'active' WHERE project_id = ?`).run(p1);
    const res = resolveCurrentGoal({ ...ctx, participantId: 'someone-else' }, { activeSceneId: s1 });
    expect(res.kind).toBe('ambiguous');
    if (res.kind === 'ambiguous') expect(res.reason).toMatch(/2 goals claim the active scene/);
  });
});
