/**
 * @jest-environment node
 *
 * S-388: goal_briefing is deterministic (same DB state → identical bytes, across separate DBs built
 * the same way) and budgeted (≤ BRIEFING_BUDGETS.total however large the ledger grows; the section
 * budgets add up within the total).
 */
import { describe, it, expect } from '@jest/globals';
import type Database from 'better-sqlite3';
import { seedProject, seedScene } from '../../../../test/helpers/create-test-database';
import { createGoalLedgerTestDb, fixedClock, sequentialIds } from '../../../../test/helpers/goal-ledger-fixtures';
import { GoalLedgerStore } from '../goal-store';
import { MemoryStore } from '../memory-store';
import { createGoal, loadBriefingSnapshot, parkGoal, recordDecision, updateGoal, type GoalContext } from '../goal-operations';
import {
  BRIEFING_BUDGETS,
  BRIEFING_SECTIONS,
  briefingBudgetCeiling,
  buildGoalBriefing,
  truncateBytes,
  utf8Bytes,
  type BriefingSnapshot,
} from '../goal-briefing';
import type { GoalEventRecord, GoalHead } from '../../../../shared/types/goal-ledger.types';

interface Built {
  db: Database.Database;
  ctx: GoalContext;
  memories: MemoryStore;
  goalId: string;
}

async function buildLedger(scale: 1 | 'huge'): Promise<Built> {
  const db = await createGoalLedgerTestDb();
  const store = new GoalLedgerStore({ db, now: fixedClock() });
  const memories = new MemoryStore(store, { newId: sequentialIds('mem') });
  const projectId = seedProject(db, { id: 'project-fixed' }).id;
  const scene = seedScene(db, projectId, { id: 'scene-fixed' }).id;
  const ctx: GoalContext = { store, projectId, participantId: null, provenance: 'agent', newId: sequentialIds('goal') };
  const n = scale === 'huge' ? 60 : 3;
  const brief = scale === 'huge' ? `make it hit harder. ${'ünïcödé words, '.repeat(800)}` : 'make the chorus hit harder\nkeep the 4-bar loop';
  const clauses = Array.from({ length: n }, (_, i) => ({ id: `c${i}`, kind: 'tempo', mode: 'required', evidence: [{ field: 'bpm', op: 'eq', value: 120 + i, note: 'x'.repeat(scale === 'huge' ? 300 : 1) }] }));
  const parent = createGoal(ctx, { brief: 'the album opener', origin: 'chat' }).state.head;
  const g = createGoal(ctx, { brief, origin: 'chat', parentGoalId: parent.id, scenes: [scene], outcome: { version: 'outcome-1', clauses } }).state.head;
  createGoal(ctx, { brief: 'a sibling sub-goal', origin: 'chat', parentGoalId: g.id === parent.id ? undefined : parent.id });
  for (let i = 0; i < n; i++) {
    recordDecision(ctx, store.requireHead(projectId, g.id), { choice: `choice ${i}`, why: `because ${'reason '.repeat(scale === 'huge' ? 40 : 1)}${i}`, alternatives: ['a', 'b'], by: 'agent' });
    memories.write({ projectId, scope: i % 2 === 0 ? 'goal' : 'project', goalId: i % 2 === 0 ? g.id : null, kind: 'preference', statement: `memory ${i} ${'detail '.repeat(scale === 'huge' ? 50 : 1)}`, source: 'brain_inferred', confidence: 0.5 });
  }
  const said = memories.write({ projectId, scope: 'project', kind: 'preference', statement: 'no reverb on the kick', source: 'user_said' }).memory;
  memories.write({ projectId, scope: 'project', kind: 'preference', statement: 'the kick wants a plate', source: 'brain_inferred', supersedes: said.id });
  updateGoal(ctx, store.requireHead(projectId, g.id), { blocker: { kind: 'missing_plugin', detail: `a saxophone instrument ${'!'.repeat(scale === 'huge' ? 400 : 1)}` } });
  store.appendEvent({
    projectId,
    goalId: g.id,
    kind: 'verdict.recorded',
    payload: {
      verdict: {
        verdict: 'partial',
        clauses: [
          { clauseId: 'c0', status: 'achieved', measured: 120 },
          { clauseId: 'c1', status: 'failed', measured: 118, threshold: 121, measurementId: 'tempo-1:abc' },
          { clauseId: 'c2', status: 'unknown', measurementId: null },
        ],
      },
    },
    provenance: 'agent',
  });
  parkGoal(ctx, store.requireHead(projectId, g.id), { note: `stopped at bar 3; next the sax answer ${'…'.repeat(scale === 'huge' ? 500 : 1)}` });
  recordDecision(ctx, store.requireHead(projectId, g.id), { choice: 'after the park', why: 'resumed', by: 'agent' });
  return { db, ctx, memories, goalId: g.id };
}

function briefingOf(b: Built): string {
  return buildGoalBriefing(loadBriefingSnapshot(b.ctx, b.memories, b.ctx.store.requireHead(b.ctx.projectId, b.goalId)));
}

describe('goal_briefing budgets', () => {
  it('section budgets plus separators fit the total', () => {
    expect(briefingBudgetCeiling()).toBeLessThanOrEqual(BRIEFING_BUDGETS.total);
    expect(BRIEFING_SECTIONS).toHaveLength(10);
  });

  it('truncateBytes cuts on a code point boundary and marks the cut', () => {
    const cut = truncateBytes('ééééé', 7);
    expect(utf8Bytes(cut)).toBeLessThanOrEqual(7);
    expect(cut).toBe('éé…');
    expect(truncateBytes('short', 10)).toBe('short');
  });

  it('a huge ledger still renders within the total, with every section heading present', async () => {
    const built = await buildLedger('huge');
    const text = briefingOf(built);
    expect(utf8Bytes(text)).toBeLessThanOrEqual(BRIEFING_BUDGETS.total);
    for (const heading of ['# Goal:', '## Brief', '## Outcome', '## Last verdict', '## Decisions', '## Blockers', '## Memories', '## Since last run', '## Park note', '## Pointers']) {
      expect(text).toContain(heading);
    }
    expect(text).toContain('brief cut:');
    expect(text).toMatch(/… \+\d+ more/);
    built.db.close();
  });
});

describe('goal_briefing determinism + content', () => {
  it('the same ledger state renders identical bytes (twice, and in a second DB built the same way)', async () => {
    const a = await buildLedger(1);
    const b = await buildLedger(1);
    const first = briefingOf(a);
    expect(briefingOf(a)).toBe(first);
    expect(briefingOf(b)).toBe(first);
    expect(first.endsWith('\n')).toBe(false);
    a.db.close();
    b.db.close();
  });

  it('S-731: on a core song the briefing points at the song\'s own intent log', async () => {
    const built = await buildLedger(1);
    const snap = loadBriefingSnapshot(built.ctx, built.memories, built.ctx.store.requireHead(built.ctx.projectId, built.goalId));
    const text = buildGoalBriefing({ ...snap, intentLogAvailable: true, intentLogInSong: true });
    expect(text).toContain('- user actions since then: the intent log (in the song) holds them');
    expect(text).not.toContain('session_intents');
    built.db.close();
  });

  it('carries the brief verbatim, one line per clause, the failing/unknown verdict clauses, decisions, the conflict and the since-last-run window', async () => {
    const built = await buildLedger(1);
    const text = briefingOf(built);
    expect(text).toContain('## Brief (the user’s words, verbatim)\nmake the chorus hit harder\nkeep the 4-bar loop');
    expect(text).toContain('## Outcome (outcome-1, v1, 3 clauses)');
    expect(text).toContain('- required tempo {"evidence":[{"field":"bpm","note":"x","op":"eq","value":120}],"id":"c0"}');
    expect(text).toMatch(/## Last verdict \(seq \d+\)\npartial · 2 failing\/unknown of 3 clauses/);
    expect(text).toContain('- [failed] {"clauseId":"c1","measured":118,"measurementId":"tempo-1:abc","threshold":121}');
    expect(text).toContain('- [unknown] {"clauseId":"c2","measurementId":null}');
    expect(text).toContain('## Decisions (last 4 of 4)');
    expect(text).toContain('- missing_plugin: a saxophone instrument !');
    expect(text).toMatch(/- memory:conflict mem-\d+ \(brain_inferred\) vs mem-\d+ \(user_said\): the user_said memory stands — "no reverb on the kick"/);
    expect(text).toMatch(/## Since last run \(after seq \d+, goal\.parked\)\n- #\d+ decision\.recorded decided after the park/);
    // With migration 095 registered (the M0 apply), the test DB has the intent log, so the briefing points at it.
    expect(text).toContain('- user actions since then: the intent log (session_intents) holds them');
    expect(text).toContain('## Park note\nstopped at bar 3; next the sax answer …');
    expect(text).toContain('- parent goal: goal-0001 "the album opener" [active]');
    expect(text).toContain('scopes: scene:scene-fixed(shared)');
    built.db.close();
  });

  it('a later write changes the bytes; a read does not', async () => {
    const built = await buildLedger(1);
    const before = briefingOf(built);
    built.ctx.store.events(built.ctx.projectId, built.goalId);
    expect(briefingOf(built)).toBe(before);
    recordDecision(built.ctx, built.ctx.store.requireHead(built.ctx.projectId, built.goalId), { choice: 'one more', why: 'w', by: 'agent' });
    expect(briefingOf(built)).not.toBe(before);
    built.db.close();
  });
});

describe('buildGoalBriefing on a bare snapshot', () => {
  const head: GoalHead = {
    id: 'g',
    projectId: 'p',
    title: 'T',
    brief: 'B',
    origin: 'cli',
    status: 'active',
    statusReason: null,
    parentGoalId: null,
    outcomeJson: null,
    outcomeVersion: 0,
    thresholdsVersion: null,
    headSeq: 1,
    parkNote: null,
    pinnedCheckpointIdsJson: '[]',
    blockersJson: '[]',
    createdAt: 't',
    updatedAt: 't',
  };
  const snapshot = (over: Partial<BriefingSnapshot>): BriefingSnapshot => ({
    head,
    openClaims: [],
    lastVerdict: null,
    decisions: [],
    decisionTotal: 0,
    memories: [],
    conflicts: [],
    boundary: null,
    sinceEvents: [],
    sinceTotal: 0,
    intentLogAvailable: false,
    parent: null,
    children: [],
    ...over,
  });

  it('renders "none" placeholders and says when the intent log exists', () => {
    const ev: GoalEventRecord = { seq: 1, goalId: 'g', projectId: 'p', kind: 'goal.created', payload: {}, participantId: null, provenance: null, actor: null, runId: null, source: 'local', createdAt: 't' };
    const text = buildGoalBriefing(snapshot({ sinceEvents: [ev], sinceTotal: 1, intentLogAvailable: true }));
    expect(text).toContain('## Outcome\nnone yet');
    expect(text).toContain('## Last verdict\nnone recorded yet');
    expect(text).toContain('## Decisions\nnone recorded');
    expect(text).toContain('## Since last run (no run yet: since the goal was created)\n- #1 goal.created');
    expect(text).toContain('the intent log (session_intents) holds them');
  });
});
