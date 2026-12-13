/**
 * @jest-environment node
 *
 * S-388: memories against a real in-memory SQLite — writable scopes, the conflict rule (newer
 * user_said beats all; user_said beats an inference; no silent merges), ranking, project scoping.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import { seedProject } from '../../../../test/helpers/create-test-database';
import { createGoalLedgerTestDb, fixedClock, sequentialIds } from '../../../../test/helpers/goal-ledger-fixtures';
import { GoalLedgerStore } from '../goal-store';
import { MemoryStore, incomingMemoryWins, rankMemories } from '../memory-store';
import { createGoal } from '../goal-operations';
import type { Memory } from '../../../../shared/types/goal-ledger.types';

let db: Database.Database;
let store: GoalLedgerStore;
let memories: MemoryStore;
let p1: string;
let p2: string;

beforeEach(async () => {
  db = await createGoalLedgerTestDb();
  store = new GoalLedgerStore({ db, now: fixedClock() });
  memories = new MemoryStore(store, { newId: sequentialIds('m') });
  p1 = seedProject(db).id;
  p2 = seedProject(db).id;
});
afterEach(() => {
  db.close();
});

function goal(projectId: string): string {
  return createGoal({ store, projectId, participantId: null, provenance: 'cli', newId: sequentialIds(`g-${projectId}`) }, { brief: 'g', origin: 'cli' })
    .state.head.id;
}

describe('MemoryStore.write', () => {
  it('writes project and goal memories; a goal memory links into the goal’s log', () => {
    const g = goal(p1);
    const pm = memories.write({ projectId: p1, scope: 'project', kind: 'preference', statement: ' no reverb on the kick ', source: 'user_said', tags: ['kick', 'kick', ' fx '] });
    expect(pm.memory).toMatchObject({ scope: 'project', goalId: null, statement: 'no reverb on the kick', tags: ['fx', 'kick'], status: 'active' });
    const gm = memories.write({ projectId: p1, scope: 'goal', goalId: g, kind: 'know_how', statement: 'brass clips above -6 dB', source: 'brain_inferred', confidence: 0.7 }, { provenance: 'agent' });
    expect(gm.memory.goalId).toBe(g);
    const [linked] = store.events(p1, g, { kinds: ['memory.linked'] });
    expect(linked).toMatchObject({ provenance: 'agent', payload: { memoryId: gm.memory.id, kind: 'know_how', supersedes: null } });
  });

  it('refuses producer/room scopes (later milestones), a goal scope without a goal, a goal of another project, bad confidence', () => {
    const g2 = goal(p2);
    expect(() => memories.write({ projectId: p1, scope: 'producer', kind: 'fact', statement: 's', source: 'user_said' })).toThrow(/not writable/);
    expect(() => memories.write({ projectId: p1, scope: 'room', kind: 'fact', statement: 's', source: 'user_said' })).toThrow(/not writable/);
    expect(() => memories.write({ projectId: p1, scope: 'goal', kind: 'fact', statement: 's', source: 'user_said' })).toThrow(/needs a goal/);
    expect(() => memories.write({ projectId: p1, scope: 'goal', goalId: g2, kind: 'fact', statement: 's', source: 'user_said' })).toThrow(/No goal/);
    expect(() => memories.write({ projectId: p1, scope: 'project', kind: 'fact', statement: 's', source: 'user_said', confidence: 1.5 })).toThrow(/confidence/);
    expect(() => memories.write({ projectId: p1, scope: 'project', kind: 'fact', statement: '  ', source: 'user_said' })).toThrow(/statement/);
  });
});

describe('the conflict rule', () => {
  it('pure precedence: newer user_said beats all; user_said beats anything else; else the newer wins', () => {
    expect(incomingMemoryWins('brain_inferred', 'user_said')).toBe(true);
    expect(incomingMemoryWins('user_said', 'user_said')).toBe(true);
    expect(incomingMemoryWins('user_said', 'brain_inferred')).toBe(false);
    expect(incomingMemoryWins('user_said', 'verifier')).toBe(false);
    expect(incomingMemoryWins('brain_inferred', 'verifier')).toBe(true);
    expect(incomingMemoryWins('user_action', 'brain_inferred')).toBe(true);
  });

  it('a newcomer that wins supersedes the old memory', () => {
    const old = memories.write({ projectId: p1, scope: 'project', kind: 'preference', statement: 'likes reverb', source: 'brain_inferred' }).memory;
    const out = memories.write({ projectId: p1, scope: 'project', kind: 'preference', statement: 'hates reverb', source: 'user_said', supersedes: old.id });
    expect(out.conflict).toBe(false);
    expect(out.superseded?.id).toBe(old.id);
    expect(memories.get(p1, old.id)?.supersededBy).toBe(out.memory.id);
    expect(memories.query(p1).memories.map((m) => m.id)).toEqual([out.memory.id]);
    expect(memories.conflictsForGoal(p1, 'none')).toEqual([]);
  });

  it('an inference contradicting the user’s word lands as superseded and surfaces as a conflict (no silent merge)', () => {
    const said = memories.write({ projectId: p1, scope: 'project', kind: 'preference', statement: 'no reverb on the kick', source: 'user_said' }).memory;
    const out = memories.write({ projectId: p1, scope: 'project', kind: 'preference', statement: 'the kick wants a plate', source: 'brain_inferred', supersedes: said.id });
    expect(out.conflict).toBe(true);
    expect(out.memory.supersededBy).toBe(said.id);
    expect(memories.get(p1, said.id)?.supersededBy).toBeNull();
    expect(memories.query(p1).memories.map((m) => m.id)).toEqual([said.id]);
    expect(memories.conflictsForGoal(p1, 'none').map((c) => [c.loser.id, c.winner.id])).toEqual([[out.memory.id, said.id]]);
  });

  it('refuses to supersede a memory that is already superseded or retired, or of another project', () => {
    const a = memories.write({ projectId: p1, scope: 'project', kind: 'fact', statement: 'a', source: 'brain_inferred' }).memory;
    memories.write({ projectId: p1, scope: 'project', kind: 'fact', statement: 'b', source: 'brain_inferred', supersedes: a.id });
    expect(() => memories.write({ projectId: p1, scope: 'project', kind: 'fact', statement: 'c', source: 'brain_inferred', supersedes: a.id })).toThrow(/superseded/);
    const r = memories.write({ projectId: p1, scope: 'project', kind: 'fact', statement: 'r', source: 'brain_inferred' }).memory;
    memories.retire(p1, r.id);
    expect(() => memories.write({ projectId: p1, scope: 'project', kind: 'fact', statement: 'd', source: 'user_said', supersedes: r.id })).toThrow(/retired/);
    expect(() => memories.write({ projectId: p2, scope: 'project', kind: 'fact', statement: 'e', source: 'user_said', supersedes: a.id })).toThrow(/No memory/);
  });
});

describe('query + ranking + scoping', () => {
  function mem(over: Partial<Memory>): Memory {
    return {
      id: 'x',
      projectId: 'p',
      scope: 'project',
      goalId: null,
      kind: 'fact',
      subject: null,
      tags: [],
      statement: 's',
      source: 'brain_inferred',
      confidence: null,
      evidence: [],
      supersededBy: null,
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...over,
    };
  }

  it('ranks scope specificity → recency → confidence → evidence → id', () => {
    const ranked = rankMemories([
      mem({ id: 'proj-new', updatedAt: '2026-02-01T00:00:00.000Z' }),
      mem({ id: 'goal-old', scope: 'goal', goalId: 'g' }),
      mem({ id: 'proj-conf', confidence: 0.9 }),
      mem({ id: 'proj-evid', confidence: 0.9, evidence: ['m1'] }),
      mem({ id: 'proj-a' }),
      mem({ id: 'proj-b' }),
    ]);
    expect(ranked.map((m) => m.id)).toEqual(['goal-old', 'proj-new', 'proj-evid', 'proj-conf', 'proj-a', 'proj-b']);
  });

  it('filters by scope / goal / kind / tags, hides retired + superseded by default, never crosses projects', () => {
    const g = goal(p1);
    memories.write({ projectId: p1, scope: 'project', kind: 'preference', statement: 'p-pref', source: 'user_said', tags: ['drums'] });
    memories.write({ projectId: p1, scope: 'goal', goalId: g, kind: 'fact', statement: 'g-fact', source: 'verifier' });
    const retired = memories.write({ projectId: p1, scope: 'project', kind: 'constraint', statement: 'old', source: 'user_said' }).memory;
    memories.retire(p1, retired.id);
    memories.write({ projectId: p2, scope: 'project', kind: 'preference', statement: 'other project', source: 'user_said', tags: ['drums'] });
    expect(memories.query(p1).total).toBe(2);
    expect(memories.query(p1, { includeRetired: true }).total).toBe(3);
    expect(memories.query(p1, { tags: ['drums'] }).memories.map((m) => m.statement)).toEqual(['p-pref']);
    expect(memories.query(p1, { scope: 'goal', goalId: g }).memories.map((m) => m.statement)).toEqual(['g-fact']);
    expect(memories.query(p1, { kind: 'constraint', includeRetired: true }).memories.map((m) => m.status)).toEqual(['retired']);
    expect(memories.forGoal(p1, g).map((m) => m.statement)).toEqual(['g-fact', 'p-pref']);
    expect(memories.query(p2).memories.map((m) => m.statement)).toEqual(['other project']);
    expect(() => memories.retire(p2, retired.id)).toThrow(/No memory/);
  });
});
