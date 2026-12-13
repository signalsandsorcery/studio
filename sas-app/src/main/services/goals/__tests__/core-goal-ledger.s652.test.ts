/**
 * @jest-environment node
 *
 * S-652 (sas-engine-core ADR 0006 amendment D35(g)): the goal ledger on a project of the engine core.
 *
 * - The fixture test: one scenario of every goal and memory write, applied to the legacy SQLite ledger and to the core
 *   ledger's fold, gives the same heads, claims, events and memories (seqs compared by order: the core's seqs are per
 *   package and memory entries take seqs too). A fold re-read from the ledger alone gives them too.
 * - Every write is ONE `goals.append` (a memory write with supersedes and its goal link; the verdict plus the
 *   achievement; the claim-expiry sweep).
 * - `GOALS_CONFLICT` re-reads the ledger and re-runs once; a second one refuses.
 * - Q5: producer and room memories are refused on a core project, with the explanation.
 * - Q2: past the threshold the app appends its snapshot and compacts; a fold re-read from the compacted ledger equals
 *   the one before.
 * - A write outside the fold's write never lands in the fold only.
 * The fake core is the core's own contract (CAS on lastSeq, 1..256 entries, pages, compaction needs a snapshot).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import { seedProject, seedScene, seedTrack } from '../../../../test/helpers/create-test-database';
import { createGoalLedgerTestDb, fixedClock, sequentialIds } from '../../../../test/helpers/goal-ledger-fixtures';
import { GoalLedgerError, GoalLedgerStore } from '../goal-store';
import { MemoryStore } from '../memory-store';
import { activateGoal, abandonGoal, createGoal, parkGoal, recordDecision, updateGoal, type GoalContext } from '../goal-operations';
import { releaseExpiredAchievedClaims } from '../goal-claim-expiry';
import {
  CORE_MEMORY_SCOPE_REFUSAL,
  CoreGoalFold,
  snapshotEntries,
  type CoreGoalsClient,
  type GoalsResult,
  type LedgerLine,
} from '../core-goal-ledger';

// ---------------------------------------------------------------------------------------------------------------
// The fake core: goals.append / get / info / compact as sas-engine-core serves them.

class FakeLedger implements CoreGoalsClient {
  lines: LedgerLine[] = [];
  firstSeq = 0;
  appends: Array<{ entries: Array<Record<string, unknown>>; ifLastSeq: number }> = [];
  compacts: number[] = [];
  /** The next N appends answer GOALS_CONFLICT (another writer got there first). */
  conflicts = 0;
  /** An append of another writer, landed before the next append of ours. */
  foreign: Array<Record<string, unknown>> = [];

  lastSeq(): number {
    return this.lines.length === 0 ? (this.firstSeq === 0 ? 0 : this.firstSeq - 1) : this.lines[this.lines.length - 1].seq;
  }

  private push(entries: Array<Record<string, unknown>>, actor: string): { firstSeq: number; lastSeq: number } {
    const first = this.lastSeq() + 1;
    entries.forEach((entry, i) => {
      const line: LedgerLine = { seq: first + i, at: 1_793_312_436_620, actor, entry: JSON.parse(JSON.stringify(entry)) as Record<string, unknown> };
      if (entries.length > 1) line.batch = { first, n: entries.length };
      this.lines.push(line);
    });
    if (this.firstSeq === 0) this.firstSeq = first;
    return { firstSeq: first, lastSeq: first + entries.length - 1 };
  }

  async append(entries: Array<Record<string, unknown>>, ifLastSeq: number, actor: string): Promise<GoalsResult<{ firstSeq: number; lastSeq: number }>> {
    if (this.foreign.length > 0) {
      this.push(this.foreign, 'agent:other');
      this.foreign = [];
    }
    if (entries.length < 1 || entries.length > 256) return { ok: false, errorCode: 'INVALID_PARAMS', error: 'entries' };
    for (const e of entries) {
      if (typeof e.kind !== 'string' || e.kind.length === 0 || e.kind.length > 64) return { ok: false, errorCode: 'INVALID_PARAMS', error: 'kind' };
      if (Buffer.byteLength(JSON.stringify(e)) > 64 * 1024) return { ok: false, errorCode: 'INVALID_PARAMS', error: 'size' };
    }
    if (this.conflicts > 0 || ifLastSeq !== this.lastSeq()) {
      if (this.conflicts > 0) this.conflicts -= 1;
      return { ok: false, errorCode: 'GOALS_CONFLICT', error: `lastSeq is ${this.lastSeq()}`, details: { lastSeq: this.lastSeq() } };
    }
    this.appends.push({ entries, ifLastSeq });
    return { ok: true, value: this.push(entries, actor) };
  }

  async get(fromSeq: number, limit = 1000): Promise<GoalsResult<{ entries: LedgerLine[]; nextSeq: number; lastSeq: number }>> {
    const start = Math.max(fromSeq, this.firstSeq, 1);
    const page = this.lines.filter((l) => l.seq >= start).slice(0, limit);
    const nextSeq = page.length > 0 ? page[page.length - 1].seq + 1 : start;
    return { ok: true, value: { entries: JSON.parse(JSON.stringify(page)) as LedgerLine[], nextSeq, lastSeq: this.lastSeq() } };
  }

  bytes(): number {
    return this.lines.reduce((n, l) => n + Buffer.byteLength(JSON.stringify(l)) + 1, 0);
  }

  async info(): Promise<GoalsResult<{ firstSeq: number; lastSeq: number; bytes: number }>> {
    return { ok: true, value: { firstSeq: this.lines[0]?.seq ?? 0, lastSeq: this.lastSeq(), bytes: this.bytes() } };
  }

  async compact(snapshotSeq: number): Promise<GoalsResult<{ accepted: boolean; firstSeq: number }>> {
    const line = this.lines.find((l) => l.seq === snapshotSeq);
    if (!line || line.entry.kind !== 'snapshot') return { ok: false, errorCode: 'INVALID_PARAMS', error: 'not a snapshot' };
    this.compacts.push(snapshotSeq);
    this.lines = this.lines.filter((l) => l.seq >= snapshotSeq);
    this.firstSeq = snapshotSeq;
    return { ok: true, value: { accepted: true, firstSeq: snapshotSeq } };
  }
}

// ---------------------------------------------------------------------------------------------------------------

const PROJECT = 'core-project-1';
let legacyDb: Database.Database;
let legacyScenes: string[];
let legacyTracks: string[];

function coreFold(client: FakeLedger, extra: Partial<ConstructorParameters<typeof CoreGoalFold>[0]> = {}): CoreGoalFold {
  return new CoreGoalFold({
    projectId: PROJECT,
    client,
    now: fixedClock(),
    newId: sequentialIds('mem'),
    scope: () => ({ scenes: legacyScenes.map((id, i) => ({ id, trackIds: i === 0 ? legacyTracks : [] })) }),
    ...extra,
  });
}

/** Every write the tools make, through the operations and the memory store, as one write each. */
type Run = <T>(fn: () => T) => Promise<T>;

async function scenario(store: GoalLedgerStore, memories: MemoryStore, run: Run): Promise<void> {
  const ctx: GoalContext = { store, projectId: PROJECT, participantId: 'p-1', provenance: 'agent', newId: sequentialIds('goal') };
  const a = await run(() =>
    createGoal(ctx, { brief: 'make the chorus hit harder\nkeep the loop', origin: 'chat', scenes: [legacyScenes[0]], claimMode: 'shared' })
  );
  const b = await run(() => createGoal(ctx, { brief: 'add a sax answer', origin: 'cli', scenes: [legacyScenes[1]], claimMode: 'exclusive' }));
  const child = await run(() => createGoal(ctx, { brief: 'tighten the kick', origin: 'chat', parentGoalId: a.state.head.id }));
  await run(() => updateGoal(ctx, store.requireHead(PROJECT, a.state.head.id), { outcome: { version: 'outcome-1', clauses: [] }, thresholdsVersion: 'thresholds-v1' }));
  await run(() => recordDecision(ctx, store.requireHead(PROJECT, a.state.head.id), { choice: 'side-chain the pad', why: 'room for the kick', alternatives: ['eq'], by: 'agent' }));
  const m1 = await run(() =>
    memories.write({ projectId: PROJECT, scope: 'project', kind: 'preference', statement: 'keep the kick dry', source: 'user_said', tags: ['kick', 'drums'] })
  );
  // A goal memory that supersedes (memory.written + memory.superseded + the goal's memory.linked, one write).
  const m2 = await run(() =>
    memories.write({ projectId: PROJECT, scope: 'goal', goalId: a.state.head.id, kind: 'know_how', statement: 'the brass clips above -6 dB', source: 'verifier' })
  );
  await run(() =>
    memories.write({ projectId: PROJECT, scope: 'goal', goalId: a.state.head.id, kind: 'know_how', statement: 'the brass clips above -3 dB', source: 'user_said', supersedes: m2.memory.id })
  );
  // A conflict: an inference that loses to the user_said memory.
  await run(() => memories.write({ projectId: PROJECT, scope: 'project', kind: 'preference', statement: 'reverb on the kick', source: 'brain_inferred', supersedes: m1.memory.id }));
  const m5 = await run(() => memories.write({ projectId: PROJECT, scope: 'project', kind: 'fact', statement: 'tempo 92', source: 'user_action', confidence: 0.5 }));
  await run(() => memories.retire(PROJECT, m5.memory.id));
  await run(() => parkGoal(ctx, store.requireHead(PROJECT, a.state.head.id), { note: 'stopped at the bridge' }));
  await run(() => activateGoal(ctx, store.requireHead(PROJECT, a.state.head.id)));
  await run(() => abandonGoal(ctx, store.requireHead(PROJECT, child.state.head.id), 'not needed'));
  // The verifier: verdict.recorded + goal.achieved (one write on core).
  await run(() =>
    store.appendEvents([
      { projectId: PROJECT, goalId: b.state.head.id, kind: 'verdict.recorded', payload: { verdict: { verdict: 'achieved', reason: 'ok' } }, provenance: 'agent' },
      { projectId: PROJECT, goalId: b.state.head.id, kind: 'goal.achieved', payload: { reason: 'ok' }, provenance: 'agent' },
    ])
  );
  // The claim-expiry sweep, a day later.
  await run(() => releaseExpiredAchievedClaims(store, PROJECT, '2026-11-30T00:00:00.000Z'));
}

/** The ledger's tables, seqs replaced by their order among the goal events (the core's seqs are per package). */
function normalized(db: Database.Database): unknown {
  const seqs = (db.prepare(`SELECT seq FROM goal_events WHERE project_id = ? ORDER BY seq`).all(PROJECT) as Array<{ seq: number }>).map((r) => r.seq);
  const rank = (s: number | null): number | null => (s === null ? null : seqs.indexOf(s) + 1);
  const goals = (db.prepare(`SELECT * FROM goals WHERE project_id = ? ORDER BY id`).all(PROJECT) as Array<Record<string, unknown>>).map((g) => ({
    ...g,
    head_seq: rank(g.head_seq as number),
  }));
  const claims = (db.prepare(`SELECT * FROM goal_scope_claims WHERE project_id = ? ORDER BY goal_id, claimed_seq, scope_kind, scope_id`).all(PROJECT) as Array<Record<string, unknown>>).map((c) => ({
    ...c,
    claimed_seq: rank(c.claimed_seq as number),
  }));
  const events = (db.prepare(`SELECT * FROM goal_events WHERE project_id = ? ORDER BY seq`).all(PROJECT) as Array<Record<string, unknown>>).map((e) => {
    const { seq: _s, synced: _y, ...rest } = e;
    void _s;
    void _y;
    // A parked goal's endSnapshot names the head seq it parked at.
    return { ...rest, payload_json: String(rest.payload_json).replace(/"goalEventSeq":(\d+)/, (_m, n: string) => `"goalEventSeq":${rank(Number(n))}`) };
  });
  const memories = db.prepare(`SELECT * FROM memories WHERE project_id = ? ORDER BY rowid`).all(PROJECT);
  return { goals, claims, events, memories };
}

beforeEach(async () => {
  legacyDb = await createGoalLedgerTestDb();
  seedProject(legacyDb, { id: PROJECT, name: 'Core' });
  legacyScenes = [seedScene(legacyDb, PROJECT, { name: 'Verse' }).id, seedScene(legacyDb, PROJECT, { name: 'Chorus' }).id];
  legacyTracks = [seedTrack(legacyDb, { project_id: PROJECT, scene_id: legacyScenes[0] }).id];
});
afterEach(() => {
  legacyDb.close();
});

describe('S-652 the fold equals the SQLite heads (D35(g) fixture test)', () => {
  it('one scenario, two stores: the same heads, claims, events and memories; a fold re-read from the ledger too', async () => {
    const legacy = new GoalLedgerStore({ db: legacyDb, now: fixedClock() });
    await scenario(legacy, new MemoryStore(legacy, { newId: sequentialIds('mem') }), async (fn) => fn());

    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    await scenario(fold.store, fold.memories, async (fn) => {
      const r = await fold.write(async () => fn(), 'agent:run-7');
      if (typeof r === 'object' && r !== null && (r as { ok?: unknown }).ok === false) throw new Error(JSON.stringify(r));
      return r as ReturnType<typeof fn>;
    });
    const want = normalized(legacyDb);
    expect(normalized(fold.db)).toEqual(want);
    expect(want).toMatchObject({ goals: expect.arrayContaining([expect.objectContaining({ status: 'achieved' })]) });

    // The ledger alone (a reopen): a new fold that reads it gives the same.
    const reopened = coreFold(ledger);
    const r = await reopened.read(async () => reopened.store.listHeads(PROJECT).length);
    expect(r).toBe(3);
    expect(normalized(reopened.db)).toEqual(want);
    // The seqs are the ledger's: each goal event's seq is its line's.
    const kinds = new Map(ledger.lines.map((l) => [l.seq, l.entry.kind]));
    for (const e of fold.db.prepare(`SELECT seq, kind FROM goal_events`).all() as Array<{ seq: number; kind: string }>) {
      expect(kinds.get(e.seq)).toBe(e.kind);
    }
    fold.close();
    reopened.close();
  });
});

describe('S-652 every write is one goals.append', () => {
  it('a memory write that supersedes, with its goal link, is one append of three entries', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    const ctx: GoalContext = { store: fold.store, projectId: PROJECT, participantId: null, provenance: 'cli', newId: sequentialIds('g') };
    const g = await fold.write(async () => createGoal(ctx, { brief: 'x', origin: 'cli' }), 'cli');
    const goalId = (g as { state: { head: { id: string } } }).state.head.id;
    const m = await fold.write(async () => fold.memories.write({ projectId: PROJECT, scope: 'goal', goalId, kind: 'fact', statement: 'a', source: 'verifier' }), 'cli');
    const before = ledger.appends.length;
    await fold.write(
      async () => fold.memories.write({ projectId: PROJECT, scope: 'goal', goalId, kind: 'fact', statement: 'b', source: 'user_said', supersedes: (m as { memory: { id: string } }).memory.id }),
      'cli'
    );
    expect(ledger.appends.length - before).toBe(1);
    expect(ledger.appends[ledger.appends.length - 1].entries.map((e) => e.kind)).toEqual(['memory.linked', 'memory.written', 'memory.superseded']);
    // The batch marker the core gives an n > 1 append.
    expect(ledger.lines[ledger.lines.length - 1].batch).toEqual({ first: ledger.lastSeq() - 2, n: 3 });
    fold.close();
  });

  it('the verdict and the achievement are one append (the legacy crash window is closed)', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    const ctx: GoalContext = { store: fold.store, projectId: PROJECT, participantId: null, provenance: 'cli', newId: sequentialIds('g') };
    const g = await fold.write(async () => createGoal(ctx, { brief: 'x', origin: 'cli' }), 'cli');
    const goalId = (g as { state: { head: { id: string } } }).state.head.id;
    const n = ledger.appends.length;
    await fold.write(
      async () =>
        fold.store.appendEvents([
          { projectId: PROJECT, goalId, kind: 'verdict.recorded', payload: { verdict: { verdict: 'achieved' } } },
          { projectId: PROJECT, goalId, kind: 'goal.achieved', payload: { reason: 'r' } },
        ]),
      'agent:v'
    );
    expect(ledger.appends.length - n).toBe(1);
    expect(ledger.appends[n].entries.map((e) => e.kind)).toEqual(['verdict.recorded', 'goal.achieved']);
    fold.close();
  });

  it('the claim-expiry sweep is one append; nothing expired sends nothing', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    const ctx: GoalContext = { store: fold.store, projectId: PROJECT, participantId: null, provenance: 'cli', newId: sequentialIds('g') };
    for (const s of legacyScenes) {
      const g = await fold.write(async () => createGoal(ctx, { brief: s, origin: 'cli', scenes: [s] }), 'cli');
      const id = (g as { state: { head: { id: string } } }).state.head.id;
      await fold.write(async () => fold.store.appendEvent({ projectId: PROJECT, goalId: id, kind: 'goal.achieved', payload: {} }), 'cli');
    }
    const n = ledger.appends.length;
    const none = await fold.write(async () => releaseExpiredAchievedClaims(fold.store, PROJECT, '2026-10-25T00:01:00.000Z'), 'app');
    expect(none).toEqual([]);
    expect(ledger.appends.length).toBe(n);
    const released = await fold.write(async () => releaseExpiredAchievedClaims(fold.store, PROJECT, '2026-11-30T00:00:00.000Z'), 'app');
    expect((released as unknown[]).length).toBe(2);
    expect(ledger.appends.length - n).toBe(1);
    expect(ledger.appends[n].entries.map((e) => e.kind)).toEqual(['scope.released', 'scope.released']);
    fold.close();
  });

  it('a refused operation sends nothing and leaves the fold as it was', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    const ctx: GoalContext = { store: fold.store, projectId: PROJECT, participantId: null, provenance: 'cli', newId: () => 'same' };
    await fold.write(async () => createGoal(ctx, { brief: 'x', origin: 'cli' }), 'cli');
    const n = ledger.appends.length;
    await expect(fold.write(async () => createGoal(ctx, { brief: 'again', origin: 'cli' }), 'cli')).rejects.toThrow(GoalLedgerError);
    expect(ledger.appends.length).toBe(n);
    expect(fold.store.listHeads(PROJECT).map((h) => h.title)).toEqual(['x']);
    fold.close();
  });
});

describe('S-652 GOALS_CONFLICT', () => {
  it('another writer first: the fold re-reads the ledger and the write runs again once, on top of it', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    const ctx: GoalContext = { store: fold.store, projectId: PROJECT, participantId: null, provenance: 'cli', newId: sequentialIds('g') };
    await fold.write(async () => createGoal(ctx, { brief: 'mine', origin: 'cli' }), 'cli');
    // Another app wrote a goal of its own meanwhile.
    ledger.foreign = [
      { kind: 'goal.created', goalId: 'theirs', payloadJson: JSON.stringify({ title: 'theirs', brief: 'theirs', origin: 'cli' }), participantId: null, provenance: 'cli', actorJson: null, runId: null, source: 'local', createdAt: '2026-10-25T00:00:00.000Z' },
    ];
    const r = await fold.write(async () => createGoal(ctx, { brief: 'second', origin: 'cli' }), 'cli');
    expect((r as { ok?: unknown }).ok).not.toBe(false);
    // The first attempt's id was taken by the attempt that the conflict rolled back; the re-run makes a new one.
    expect(fold.store.listHeads(PROJECT).map((h) => h.id).sort()).toEqual(['g-0001', 'g-0003', 'theirs']);
    expect(ledger.appends.length).toBe(2);
    expect(fold.lastSeq).toBe(ledger.lastSeq());
    fold.close();
  });

  it('a second conflict refuses as a conflict and nothing lands', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    const ctx: GoalContext = { store: fold.store, projectId: PROJECT, participantId: null, provenance: 'cli', newId: sequentialIds('g') };
    ledger.conflicts = 2;
    const r = await fold.write(async () => createGoal(ctx, { brief: 'x', origin: 'cli' }), 'cli');
    expect(r).toMatchObject({ ok: false, errorCode: 'GOALS_CONFLICT' });
    expect(fold.store.listHeads(PROJECT)).toEqual([]);
    expect(ledger.lines).toEqual([]);
    fold.close();
  });
});

describe('S-652 Q5: producer and room memories are refused on a core project', () => {
  it.each(['producer', 'room'] as const)('%s', async (scope) => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    await expect(
      fold.write(async () => fold.memories.write({ projectId: PROJECT, scope, kind: 'preference', statement: 'loud', source: 'user_said' }), 'cli')
    ).rejects.toThrow(CORE_MEMORY_SCOPE_REFUSAL);
    expect(ledger.appends).toEqual([]);
    fold.close();
  });
});

describe('S-652 Q2: compaction past the threshold', () => {
  it('appends the fold as a snapshot and compacts at the next idle point; a fold re-read from it is the same', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger, { compactThresholdBytes: 4000 });
    const ctx: GoalContext = { store: fold.store, projectId: PROJECT, participantId: null, provenance: 'cli', newId: sequentialIds('g') };
    const g = await fold.write(async () => createGoal(ctx, { brief: 'x', origin: 'cli', scenes: [legacyScenes[0]] }), 'cli');
    const id = (g as { state: { head: { id: string } } }).state.head.id;
    for (let i = 0; i < 12 && ledger.compacts.length === 0; i += 1) {
      await fold.write(async () => fold.memories.write({ projectId: PROJECT, scope: 'goal', goalId: id, kind: 'fact', statement: `note ${i} ${'x'.repeat(200)}`, source: 'verifier' }), 'cli');
      await new Promise((r) => setImmediate(r));
      await fold.read(async () => null);
    }
    expect(ledger.compacts.length).toBe(1);
    expect(ledger.lines[0].entry.kind).toBe('snapshot');
    expect(fold.firstSeq).toBe(ledger.compacts[0]);
    const reread = coreFold(ledger);
    await reread.read(async () => null);
    expect(normalized(reread.db)).toEqual(normalized(fold.db));
    // And it keeps working on top of the snapshot.
    const r = await reread.write(async () => recordDecision({ ...ctx, store: reread.store }, reread.store.requireHead(PROJECT, id), { choice: 'c', why: 'w', by: 'agent' }), 'cli');
    expect((r as { ok?: unknown }).ok).not.toBe(false);
    expect(reread.store.countEvents(PROJECT, id, 'decision.recorded')).toBe(1);
    fold.close();
    reread.close();
  });

  it('below the threshold nothing is compacted', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    const ctx: GoalContext = { store: fold.store, projectId: PROJECT, participantId: null, provenance: 'cli', newId: sequentialIds('g') };
    await fold.write(async () => createGoal(ctx, { brief: 'x', origin: 'cli' }), 'cli');
    await new Promise((r) => setImmediate(r));
    await fold.read(async () => null);
    expect(ledger.compacts).toEqual([]);
    fold.close();
  });
});

describe('S-652 a write outside the fold write never lands only in the fold', () => {
  it('appendEvents, a memory write and a retire are refused outside write()', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    await fold.read(async () => null);
    expect(() => fold.store.appendEvents([{ projectId: PROJECT, goalId: 'g', kind: 'goal.created', payload: {} }])).toThrow(/goes through the core ledger/);
    expect(() => fold.memories.write({ projectId: PROJECT, scope: 'project', kind: 'fact', statement: 'a', source: 'user_said' })).toThrow(/goes through the core ledger/);
    expect(() => fold.memories.retire(PROJECT, 'm')).toThrow(/goes through the core ledger/);
    expect(ledger.appends).toEqual([]);
    fold.close();
  });
});

describe('S-652 another writer: event.goalsAppended', () => {
  it('lines past the fold are read before its next use', async () => {
    const ledger = new FakeLedger();
    const fold = coreFold(ledger);
    await fold.read(async () => null);
    await ledger.append(
      [{ kind: 'goal.created', goalId: 'cli-goal', payloadJson: JSON.stringify({ title: 'from the cli', brief: 'b', origin: 'cli' }), participantId: null, provenance: 'cli', actorJson: null, runId: null, source: 'local', createdAt: '2026-10-25T00:00:00.000Z' }],
      0,
      'cli'
    );
    fold.onAppended({ firstSeq: 1, lastSeq: 1, actor: 'cli' });
    const heads = await fold.read(async () => fold.store.listHeads(PROJECT).map((h) => h.id));
    expect(heads).toEqual(['cli-goal']);
    fold.close();
  });
});


function eventEntry(id: string): Record<string, unknown> {
  return { kind: 'goal.created', goalId: id, payloadJson: JSON.stringify({ title: id, brief: id, origin: 'cli' }), source: 'local', createdAt: '2026-10-25T00:00:00.000Z' };
}
function smallPages(ledger: FakeLedger): void {
  const get = ledger.get.bind(ledger);
  ledger.get = (from) => get(from, 1);
}

describe('S-652 paged replay and cancellation amendments', () => {
  it('yields after committed pages and reconstructs a snapshot split across pages', async () => {
    const ledger = new FakeLedger();
    await ledger.append([eventEntry('old'), { kind: 'snapshot', parts: 2 },
      { kind: 'snapshot.part', part: 0, events: [{ seq: 1, ...eventEntry('snap') }], memories: [] },
      { kind: 'snapshot.part', part: 1, events: [], memories: [] }, eventEntry('tail')], 0, 'cli');
    smallPages(ledger);
    const fold = coreFold(ledger);
    let yielded = false, calls = 0;
    const get = ledger.get.bind(ledger);
    ledger.get = async (from) => {
      if (++calls === 1) setImmediate(() => { yielded = true; });
      if (calls === 2) { expect(yielded).toBe(true); expect(fold.db.prepare('SELECT count(*) AS n FROM goal_events').get()).toEqual({ n: 1 }); }
      return get(from);
    };
    expect(await fold.read(async () => fold.store.listHeads(PROJECT).map((h) => h.id).sort())).toEqual(['snap', 'tail']);
    expect(fold.lastSeq).toBe(ledger.lastSeq());
    fold.close();
  });

  it.each([false, true])('an incomplete snapshot retains prior data (ordinary continuation=%s)', async (continuation) => {
    const ledger = new FakeLedger();
    const entries = [eventEntry('old'), { kind: 'snapshot', parts: 2 }, { kind: 'snapshot.part', part: 0, events: [{ seq: 1, ...eventEntry('discarded') }], memories: [] }];
    if (continuation) entries.push(eventEntry('tail'));
    await ledger.append(entries, 0, 'cli'); smallPages(ledger);
    const fold = coreFold(ledger);
    expect(await fold.read(async () => fold.store.listHeads(PROJECT).map((h) => h.id).sort())).toEqual(continuation ? ['old', 'tail'] : ['old']);
    fold.close();
  });

  it.each([false, true])('a failed page restores rows/heads/cursor and the next read retries (initial=%s)', async (initial) => {
    const ledger = new FakeLedger(); smallPages(ledger);
    const fold = coreFold(ledger);
    if (!initial) { await ledger.append([eventEntry('old')], 0, 'cli'); await fold.read(async () => null); }
    const before = normalized(fold.db), cursor = fold.lastSeq;
    await ledger.append([eventEntry('next-1'), eventEntry('next-2')], ledger.lastSeq(), 'cli');
    fold.onAppended({ lastSeq: ledger.lastSeq() });
    const get = ledger.get.bind(ledger); let calls = 0, fail = true;
    ledger.get = async (from) => ++calls === 2 && fail ? { ok: false, errorCode: 'ENGINE_BUSY', error: 'synthetic page failure' } : get(from);
    expect(await fold.read(async () => 'must not read')).toMatchObject({ ok: false, errorCode: 'ENGINE_BUSY' });
    expect(normalized(fold.db)).toEqual(before); expect(fold.lastSeq).toBe(cursor); expect(fold.stale).toBe(true);
    fail = false;
    expect(await fold.read(async () => fold.store.listHeads(PROJECT).length)).toBe(initial ? 2 : 3);
    expect(fold.lastSeq).toBe(ledger.lastSeq()); fold.close();
  });

  it.each([false, true])('a foreign notice during a no-op/refused write remains pending (refused=%s)', async (refused) => {
    const ledger = new FakeLedger(); const fold = coreFold(ledger);
    await fold.read(async () => null);
    await fold.write(async () => {
      await ledger.append([eventEntry('foreign')], 0, 'other');
      fold.onAppended({ lastSeq: ledger.lastSeq() });
      return { success: !refused };
    }, 'cli', (r) => !r.success);
    expect(await fold.read(async () => fold.store.listHeads(PROJECT).map((h) => h.id))).toEqual(['foreign']);
    fold.close();
  });

  it('an append notification after the page was captured forces another refresh', async () => {
    const ledger = new FakeLedger(); const fold = coreFold(ledger);
    const get = ledger.get.bind(ledger); let first = true;
    ledger.get = async (from, limit) => {
      const reply = await get(from, limit);
      if (first) { first = false; await ledger.append([eventEntry('foreign')], 0, 'other'); fold.onAppended({ lastSeq: 1 }); }
      return reply;
    };
    await fold.read(async () => null);
    expect(fold.stale).toBe(true);
    expect(await fold.read(async () => fold.store.listHeads(PROJECT).map((h) => h.id))).toEqual(['foreign']); fold.close();
  });

  it.each(['count', 'bytes'])('an oversized ordinary transaction refuses before ANY append (%s)', async (size) => {
    const ledger = new FakeLedger(); const fold = coreFold(ledger);
    const r = await fold.write(async () => fold.store.appendEvents(Array.from({ length: size === 'count' ? 257 : 1 }, (_, i) => ({
      projectId: PROJECT, goalId: `big-${i}`, kind: 'goal.created', payload: { title: 'large', brief: 'large', origin: 'cli', padding: size === 'bytes' ? 'x'.repeat(65536) : '' },
    }))), 'cli');
    expect(r).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(ledger.appends).toEqual([]); expect(fold.store.listHeads(PROJECT)).toEqual([]); fold.close();
  });

  it('close invalidates queued writes immediately but lets an in-flight transaction roll back before closing SQLite', async () => {
    const ledger = new FakeLedger(); const fold = coreFold(ledger);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; }); const started = new Promise<void>((r) => { entered = r; });
    const first = fold.write(async () => {
      fold.store.appendEvent({ projectId: PROJECT, goalId: 'old', kind: 'goal.created', payload: { title: 'old', brief: 'old', origin: 'cli' } });
      entered(); await gate; return true;
    }, 'cli');
    await started;
    let secondRan = false;
    const second = fold.write(async () => { secondRan = true; return true; }, 'cli');
    fold.close(); expect(fold.db.open).toBe(true); release();
    expect(await first).toMatchObject({ ok: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING' });
    expect(await second).toMatchObject({ ok: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING' });
    expect(secondRan).toBe(false); expect(ledger.appends).toEqual([]);
    await new Promise<void>((r) => setImmediate(r)); expect(fold.db.open).toBe(false);
  });

  it('a snapshot reconstructed from real fold rows survives one-entry pages', async () => {
    const ledger = new FakeLedger(); const original = coreFold(ledger);
    await original.write(async () => createGoal({ store: original.store, projectId: PROJECT, participantId: null, provenance: null, newId: () => 'snapshot-goal' }, { brief: 'x', origin: 'cli' }), 'cli');
    const compacted = new FakeLedger(); await compacted.append(snapshotEntries(original.db), 0, 'cli'); smallPages(compacted);
    const reread = coreFold(compacted); await reread.read(async () => null);
    expect(normalized(reread.db)).toEqual(normalized(original.db)); original.close(); reread.close();
  });
});


describe('S-652 multipart snapshot progress', () => {
  it('a refused later snapshot chunk never compacts or loses the preceding durable ledger', async () => {
    const ledger = new FakeLedger();
    const rows = Array.from({ length: 257 }, (_, i) => ({ ...eventEntry(`large-${i}`), payloadJson: JSON.stringify({ title: `large-${i}`, brief: 'x', origin: 'cli', padding: 'x'.repeat(49 * 1024) }) }));
    await ledger.append(rows.slice(0, 256), 0, 'cli'); await ledger.append(rows.slice(256), 256, 'cli');
    const fold = coreFold(ledger); await fold.read(async () => null);
    const before = normalized(fold.db), append = ledger.append.bind(ledger); let chunks = 0;
    ledger.append = async (entries, seq, actor) => ++chunks === 2 ? { ok: false, errorCode: 'ENGINE_BUSY', error: 'synthetic later chunk failure' } : append(entries, seq, actor);
    expect(await fold.compactNow()).toMatchObject({ ok: false, errorCode: 'ENGINE_BUSY' });
    expect(chunks).toBe(2); expect(ledger.compacts).toEqual([]); expect(normalized(fold.db)).toEqual(before);
    const reopened = coreFold(ledger); await reopened.read(async () => null);
    expect(normalized(reopened.db)).toEqual(before);
    expect(await fold.read(async () => fold.store.listHeads(PROJECT).length)).toBe(257);
    fold.close(); reopened.close();
  });
  it('closing while a post-write size check waits cannot schedule a compaction', async () => {
    const ledger = new FakeLedger(); const fold = coreFold(ledger, { compactThresholdBytes: 1 });
    await fold.read(async () => null);
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), entered = new Promise<void>((r) => { started = r; });
    const info = ledger.info.bind(ledger);
    ledger.info = async () => { started(); await gate; return info(); };
    await fold.write(async () => createGoal({ store: fold.store, projectId: PROJECT, participantId: null, provenance: null, newId: () => 'g' }, { brief: 'x', origin: 'cli' }), 'cli');
    await entered; fold.close(); release();
    await new Promise<void>((r) => setImmediate(r));
    expect(ledger.compacts).toEqual([]); expect(ledger.appends).toHaveLength(1);
  });
});


describe('S-652 uncertain append recovery', () => {
  it('the final conflict still invalidates the cache even without an append notification', async () => {
    const ledger = new FakeLedger(); const fold = coreFold(ledger); const append = ledger.append.bind(ledger); let count = 0;
    ledger.append = async () => {
      await append([eventEntry(`foreign-${++count}`)], ledger.lastSeq(), 'other');
      return { ok: false, errorCode: 'GOALS_CONFLICT', error: 'foreign append' };
    };
    const r = await fold.write(async () => createGoal({ store: fold.store, projectId: PROJECT, participantId: null, provenance: null, newId: () => 'mine' }, { brief: 'x', origin: 'cli' }), 'cli');
    expect(r).toMatchObject({ ok: false, errorCode: 'GOALS_CONFLICT' }); expect(count).toBe(2); expect(fold.stale).toBe(true);
    expect(await fold.read(async () => fold.store.listHeads(PROJECT).map((h) => h.id).sort())).toEqual(['foreign-1', 'foreign-2']); fold.close();
  });
  it.each(['failure', 'throw', 'bad-reply'])('replays an accepted append with a lost %s reply and no notice', async (kind) => {
    const ledger = new FakeLedger(); const fold = coreFold(ledger); const append = ledger.append.bind(ledger);
    ledger.append = async (...args) => {
      await append(...args);
      if (kind === 'throw') throw new Error('synthetic lost reply');
      return { ok: false, errorCode: kind === 'bad-reply' ? 'BAD_REPLY' : 'ENGINE_ERROR', error: 'synthetic lost reply' };
    };
    const result = fold.write(async () => createGoal({ store: fold.store, projectId: PROJECT, participantId: null, provenance: null, newId: () => 'durable' }, { brief: 'x', origin: 'cli' }), 'cli');
    if (kind === 'throw') await expect(result).rejects.toThrow('lost reply'); else expect(await result).toMatchObject({ ok: false });
    expect(fold.stale).toBe(true); expect(fold.store.listHeads(PROJECT)).toEqual([]);
    expect(await fold.read(async () => fold.store.listHeads(PROJECT).map((h) => h.id))).toEqual(['durable']); fold.close();
  });
  it('keeps both the primary fold and SQLite temporary replay tables in memory', () => {
    const fold = coreFold(new FakeLedger());
    expect(fold.db.pragma('temp_store', { simple: true })).toBe(2);
    expect(fold.db.name).toBe(':memory:'); fold.close();
  });
});

describe('S-675: the ledger refused at its byte cap (goalsBytes)', () => {
  /** The core's cap (goals.rs:328-338) applies to EVERY append, snapshots included, unless `snapshotsExempt`. */
  async function cappedFold(snapshotsExempt: boolean): Promise<{ ledger: FakeLedger; fold: CoreGoalFold; warnings: string[]; refused: () => number }> {
    const ledger = new FakeLedger();
    // Another writer filled the ledger; no write of this fold ever ran its post-write size check.
    await ledger.append([eventEntry('foreign-1'), eventEntry('foreign-2')], 0, 'agent:other');
    const warnings: string[] = [];
    const fold = coreFold(ledger, { compactThresholdBytes: 1, warn: (m: string): void => { warnings.push(m); } });
    await fold.read(async () => null);
    const append = ledger.append.bind(ledger);
    let refused = 0;
    ledger.append = async (entries, ifLastSeq, actor) => {
      if (snapshotsExempt && entries.some((e) => e.kind === 'snapshot')) return append(entries, ifLastSeq, actor);
      if (snapshotsExempt && refused > 0) return append(entries, ifLastSeq, actor);
      refused += 1;
      return { ok: false, errorCode: 'MODEL_LIMIT_EXCEEDED', error: 'The goal ledger holds at most 1 bytes', details: { kind: 'goalsBytes', limit: 1, bytes: ledger.bytes() } };
    };
    return { ledger, fold, warnings, refused: () => refused };
  }
  const create = (fold: CoreGoalFold): Promise<unknown> =>
    fold.write(async () => createGoal({ store: fold.store, projectId: PROJECT, participantId: null, provenance: null, newId: () => 'mine' }, { brief: 'x', origin: 'cli' }), 'cli');
  const settle = async (fold: CoreGoalFold): Promise<void> => {
    await new Promise<void>((res) => setImmediate(res));
    await fold.read(async () => null);
  };

  it('at the real cap: nothing is written, the scheduled compaction is refused too, and both are told (no silent failure)', async () => {
    const { ledger, fold, warnings, refused } = await cappedFold(false);
    expect(await create(fold)).toMatchObject({ ok: false, errorCode: 'MODEL_LIMIT_EXCEEDED' });
    await settle(fold);
    expect(refused()).toBe(2); // the write, then the compaction's snapshot
    expect(ledger.compacts).toEqual([]);
    expect(ledger.lines.map((l) => l.entry.kind)).toEqual(['goal.created', 'goal.created']);
    expect(warnings.some((w) => w.includes('byte cap'))).toBe(true);
    expect(warnings.some((w) => w.startsWith('[CoreGoals] compaction failed: MODEL_LIMIT_EXCEEDED'))).toBe(true);
    expect(await fold.read(async () => fold.store.listHeads(PROJECT).map((h) => h.id).sort())).toEqual(['foreign-1', 'foreign-2']);
    fold.close();
  });

  it('with the snapshot exempt from the cap (the core-side fix): the refusal schedules a compaction that lands, then a write does', async () => {
    const { ledger, fold, warnings } = await cappedFold(true);
    expect(await create(fold)).toMatchObject({ ok: false, errorCode: 'MODEL_LIMIT_EXCEEDED' });
    await settle(fold);
    expect(ledger.compacts).toHaveLength(1);
    expect(ledger.lines[0].entry.kind).toBe('snapshot');
    expect(warnings.some((w) => w.includes('compaction failed'))).toBe(false);
    expect((await create(fold)) as { ok?: unknown }).not.toMatchObject({ ok: false });
    fold.close();
  });
});
