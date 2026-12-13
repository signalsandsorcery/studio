/**
 * @jest-environment node
 *
 * S-731 (Steve D-577 "Move it into the song"; Mac A's rulings on #68 / #74): a core song's intent log goes into the
 * song package (the core's `actions.*`), never the music DB. Driven over a REAL music DB (better-sqlite3 in memory,
 * migration 095, `foreign_keys = ON`) and a fake core action log that behaves as sas-engine-core e760c737's:
 *   1. never the DB for a core song, across before-open, opening, open, edits, a UI gesture, a refusal, a consent
 *      revoke, Save As, close (with an intent still running) and reopen; and handle routing both ways (ruling 1);
 *   2. Save As: entries queued while the core answers ENGINE_BUSY follow the ref onto the copy (ruling 2);
 *   3. seqs: pending records have no seq; a stored one has the core's; a dropped batch never makes a cursor skip (ruling 3);
 *   4. batching and backpressure; 5. the failure policy; 6. an older core; 7. compaction at 32 MiB; 8. v1 unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import { applySessionIntents095 as sessionIntents } from '../../../test/helpers/v1-partial/session-intents-095';
import { IntentLog, SqliteIntentStore, type IntentReadRow, type IntentRecord } from '../intent-log';
import {
  COMPACT_AT_BYTES,
  CoreIntentSink,
  FLUSH_MAX_ENTRIES,
  type ActionsLine,
  type ActionsResult,
  type CoreActionsClient,
} from '../core-intent-sink';
import {
  notifyCoreProjectMoved,
  setCoreProjectClosing,
  setCoreProjectOpening,
  setCurrentCoreProject,
  updateCurrentCoreProject,
  type CoreProjectState,
} from '../core-project-state';
import { LOCAL_OWNER_ACTOR } from '../../../shared/types/actor';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RunRecorder } from '../run-recorder';
import { ConsentLedger } from '../consent-ledger';

const A = 'core:/lab/Song A.sasproject';
const B = 'core:/lab/Song B.sasproject';
const COPY = 'core:/lab/Song A copy.sasproject';

function state(id: string): CoreProjectState {
  return {
    id,
    path: id.slice('core:'.length),
    uuid: `uuid-${id}`,
    name: 'Song',
    tempo: 120,
    mode: 'readWrite',
    readOnly: false,
    readOnlyWhy: null,
    seq: 0,
    committed: { generation: 1, lastSeq: 0 },
    notices: [],
    openedAt: 0,
  } as CoreProjectState;
}

/** A fake of the core's action log: its lines, its seqs (given back on a refusal), scripted refusals. */
class FakeActions implements CoreActionsClient {
  lines: ActionsLine[] = [];
  firstSeq = 0;
  appends: number[] = [];
  inFlight = 0;
  maxInFlight = 0;
  /** The next append answers with this code (once each). */
  refuse: string[] = [];
  compacts: Array<{ through: number; marker: number }> = [];
  bytes = 0;
  gate: Promise<void> | null = null;

  async append(entries: Array<Record<string, unknown>>, actor: string): Promise<ActionsResult<{ firstSeq: number; lastSeq: number }>> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.gate) await this.gate;
      await Promise.resolve();
      const code = this.refuse.shift();
      if (code) return { ok: false, errorCode: code, error: `${code} (fake)` };
      this.appends.push(entries.length);
      const first = (this.lines.at(-1)?.seq ?? 0) + 1;
      entries.forEach((entry, i) => this.lines.push({ seq: first + i, at: 1_793_312_436_620, actor, entry }));
      this.bytes += JSON.stringify(entries).length;
      if (this.firstSeq === 0) this.firstSeq = first;
      return { ok: true, value: { firstSeq: first, lastSeq: first + entries.length - 1 } };
    } finally {
      this.inFlight--;
    }
  }

  async get(fromSeq: number, limit = 1000): Promise<ActionsResult<{ entries: ActionsLine[]; firstSeq: number; lastSeq: number; nextSeq: number; openEpoch: string }>> {
    const from = Math.max(fromSeq, this.lines[0]?.seq ?? 1);
    const page = this.lines.filter((l) => l.seq >= from).slice(0, limit);
    const last = this.lines.at(-1)?.seq ?? 0;
    return { ok: true as const, value: { entries: page, firstSeq: this.lines[0]?.seq ?? 0, lastSeq: last, nextSeq: (page.at(-1)?.seq ?? from - 1) + 1, openEpoch: 'e'.repeat(16) } };
  }

  async info(): Promise<ActionsResult<{ firstSeq: number; lastSeq: number; bytes: number; compactionPending: boolean; openEpoch: string }>> {
    return {
      ok: true as const,
      value: { firstSeq: this.lines[0]?.seq ?? 0, lastSeq: this.lines.at(-1)?.seq ?? 0, bytes: this.bytes, compactionPending: this.compacts.length > 0, openEpoch: 'e'.repeat(16) },
    };
  }

  async compact(through: number, marker: number): Promise<ActionsResult<{ accepted: boolean; firstSeq: number }>> {
    this.compacts.push({ through, marker });
    this.lines = this.lines.filter((l) => l.seq > through);
    return { ok: true as const, value: { accepted: true, firstSeq: through + 1 } };
  }

  tools(): string[] {
    return this.lines.map((l) => String(l.entry.tool ?? l.entry.kind));
  }
}

let db: Database.Database;
let actions: FakeActions;
let sink: CoreIntentSink;
let served = true;
let warnings: string[];

function dbRows(): Array<{ tool: string; project_id: string | null; status: string }> {
  return db.prepare('SELECT tool, project_id, status FROM session_intents ORDER BY seq').all() as Array<{ tool: string; project_id: string | null; status: string }>;
}

function openCore(id: string): void {
  setCoreProjectOpening(true);
  sink.sync();
  setCurrentCoreProject(state(id));
  setCoreProjectOpening(false);
  sink.sync();
}

function openCoreWith(other: CoreIntentSink, id: string): void {
  setCurrentCoreProject(state(id));
  other.sync();
}

/** Let the post-flush compaction check run to its end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

function closeCore(): void {
  setCoreProjectClosing(true);
  setCurrentCoreProject(null);
  setCoreProjectClosing(false);
  sink.sync();
}

const log = (): IntentLog => IntentLog.getInstance();
const intent = (projectId: string | null, tool: string, status: 'pending' | 'applied' | 'refused' = 'pending', params: unknown = { n: 1 }) =>
  log().begin({ projectId, actor: LOCAL_OWNER_ACTOR, tool, params, status });

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT)');
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('legacy-1', 'Old');
  sessionIntents(db);
  IntentLog.resetForTests(new SqliteIntentStore(db));
  actions = new FakeActions();
  served = true;
  warnings = [];
  // Timers never fire on their own here: every flush is the test's (a stray timer never reaches the next test).
  sink = new CoreIntentSink({
    client: () => actions,
    served: () => served,
    warn: (l) => warnings.push(l),
    setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
    clearTimer: () => undefined,
  });
  log().setSink(sink);
  setCurrentCoreProject(null);
  setCoreProjectOpening(false);
  setCoreProjectClosing(false);
  sink.sync();
});

afterEach(() => {
  setCurrentCoreProject(null);
  setCoreProjectOpening(false);
  setCoreProjectClosing(false);
  IntentLog.resetForTests();
  db.close();
  jest.restoreAllMocks();
});

describe('1. never the music DB for a core song; the handle carries its destination', () => {
  it('no session_intents write from any intent begun under a core project, across the whole lifecycle', async () => {
    const run = jest.spyOn(Database.prototype, 'prepare');
    // Before any project: a project-less intent is the store's (the DB), as before.
    log().end(intent(null, 'list_projects'), { status: 'applied', eventTypes: [] });
    const baseline = dbRows().length;
    expect(baseline).toBe(1);
    const writes = (): string[] => run.mock.calls.map((c) => String(c[0])).filter((q) => /INSERT INTO session_intents|UPDATE session_intents/.test(q));
    const writesBefore = writes().length; // its INSERT and its outcome's UPDATE, before any core project
    // The opening window: no core ref yet, and still never the DB.
    setCoreProjectOpening(true);
    sink.sync();
    log().begin({ projectId: null, actor: LOCAL_OWNER_ACTOR, tool: 'consent_revoke', params: {}, status: 'applied' });
    log().begin({ projectId: null, actor: LOCAL_OWNER_ACTOR, tool: 'mix_set_level', params: { levelDb: 4 }, status: 'refused', error: 'opening' });
    setCurrentCoreProject(state(A));
    setCoreProjectOpening(false);
    sink.sync();
    // Open: a tool edit, a UI gesture, a panel data write, a refusal, a consent revoke.
    const edit = intent(A, 'mix_set_level', 'pending', { trackId: 'Bass', levelDb: 4 });
    log().recordUndo(edit, { inverse: { core: { ref: A, seqs: [7] } } });
    log().end(edit, { status: 'applied', eventTypes: ['track:volume-changed'] });
    log().end(intent(A, 'project-binding:set-track-volume'), { status: 'applied', eventTypes: [] });
    log().end(intent(A, 'pluginHost:sas.drums.setSceneData'), { status: 'applied', eventTypes: [] });
    intent(A, 'db_query', 'refused');
    log().begin({ projectId: null, actor: LOCAL_OWNER_ACTOR, tool: 'consent_revoke', params: {}, status: 'applied' });
    await sink.flush();
    // Save As: the session follows the document onto the copy.
    updateCurrentCoreProject({ id: COPY, path: COPY.slice(5) });
    notifyCoreProjectMoved(COPY);
    sink.movedTo(COPY);
    log().end(intent(COPY, 'scene_create'), { status: 'applied', eventTypes: [] });
    // Close with an intent still running: it is appended as pending, then the session ends.
    const running = intent(COPY, 'compose_scene');
    await sink.beforeClose();
    closeCore();
    log().end(running, { status: 'applied', eventTypes: [] });
    // Reopen.
    openCore(A);
    log().end(intent(A, 'track_mute'), { status: 'applied', eventTypes: [] });
    await sink.flush();
    expect(dbRows()).toHaveLength(baseline);
    expect(writesBefore).toBe(2);
    expect(writes()).toHaveLength(writesBefore);
    expect(actions.tools()).toEqual([
      'mix_set_level',
      'project-binding:set-track-volume',
      'pluginHost:sas.drums.setSceneData',
      'db_query',
      'scene_create',
      'compose_scene',
      'track_mute',
    ]);
    const composed = actions.lines.find((l) => l.entry.tool === 'compose_scene');
    expect(composed?.entry.status).toBe('pending');
    const mix = actions.lines[0].entry;
    expect(mix).toMatchObject({ kind: 'intent', params: { trackId: 'Bass', levelDb: 4 }, status: 'applied', inverse: { core: { ref: A, seqs: [7] } } });
    expect(warnings.some((w) => /ended after its close/.test(w))).toBe(true);
  });

  it('a legacy-begun intent that ends after a core open completes its own DB row; the reverse lands in the song', async () => {
    const legacy = intent('legacy-1', 'project_open');
    openCore(A);
    log().end(legacy, { status: 'applied', eventTypes: [] });
    expect(dbRows()).toEqual([{ tool: 'project_open', project_id: 'legacy-1', status: 'applied' }]);
    const core = intent(A, 'project_switch');
    await sink.beforeClose();
    closeCore();
    log().end(core, { status: 'applied', eventTypes: [] });
    expect(dbRows()).toHaveLength(1);
    expect(actions.lines.map((l) => [l.entry.tool, l.entry.status])).toEqual([['project_switch', 'pending']]);
  });
});

describe('2. Save As: the queue follows the ref', () => {
  it('entries queued while the core answers ENGINE_BUSY are appended to the copy, none dropped', async () => {
    openCore(A);
    log().end(intent(A, 'one'), { status: 'applied', eventTypes: [] });
    actions.refuse = ['ENGINE_BUSY'];
    await sink.flush();
    expect(actions.lines).toHaveLength(0);
    updateCurrentCoreProject({ id: COPY, path: COPY.slice(5) });
    sink.movedTo(COPY);
    log().end(intent(COPY, 'two'), { status: 'applied', eventTypes: [] });
    await sink.flush();
    expect(actions.tools()).toEqual(['one', 'two']);
    expect(warnings).toEqual([]);
    expect(log().isDurable(COPY)).toBe(true);
  });
});

describe('3. seqs: never provisional', () => {
  it('queued and running records read back as pending with no seq; stored ones carry the core seq', async () => {
    openCore(A);
    log().end(intent(A, 'stored'), { status: 'applied', eventTypes: [] });
    await sink.flush();
    log().end(intent(A, 'queued'), { status: 'applied', eventTypes: [] });
    intent(A, 'running');
    const rows: IntentReadRow[] = await log().read({ coreProjectRef: A });
    expect(rows.map((r) => [r.tool, 'seq' in r ? r.seq : 'none', 'pending' in r])).toEqual([
      ['stored', 1, false],
      ['queued', 'none', true],
      ['running', 'none', true],
    ]);
  });

  it('a dropped batch takes no seq: the song log stays contiguous, a cursor skips nothing, observers still hear it', async () => {
    const seen: IntentRecord[] = [];
    log().observe((r) => seen.push(r));
    openCore(A);
    log().end(intent(A, 'a'), { status: 'applied', eventTypes: [] });
    await sink.flush();
    const cursor = ((await log().read({ coreProjectRef: A }))[0] as IntentRecord).seq;
    log().end(intent(A, 'b'), { status: 'applied', eventTypes: [] });
    actions.refuse = ['INVALID_PARAMS'];
    await sink.flush();
    // AMEND 1: the session is no longer durable: a new intent goes to the ring, never the song or the DB.
    const c = intent(A, 'c');
    expect(c.dest).toBe('ring');
    log().end(c, { status: 'applied', eventTypes: [] });
    await sink.flush();
    expect(actions.lines.map((l) => l.seq)).toEqual([cursor]);
    // Nothing stored after the cursor; the dropped and later records are read back unstored, with no seq (NIT 1).
    const after = await log().read({ coreProjectRef: A, since: cursor });
    expect(after.map((r) => [r.tool, 'seq' in r, 'unstored' in r])).toEqual([
      ['b', false, true],
      ['c', false, true],
    ]);
    expect(seen.map((r) => [r.tool, r.seq === 0 ? 'unstored' : 'stored'])).toEqual([
      ['a', 'stored'],
      ['b', 'unstored'],
      ['c', 'stored'],
    ]);
    expect(dbRows()).toHaveLength(0);
  });

  it('observers hear a song record only once its append answered, with the core seq', async () => {
    const seen: IntentRecord[] = [];
    log().observe((r) => seen.push(r));
    openCore(A);
    log().end(intent(A, 'x'), { status: 'applied', eventTypes: [] });
    expect(seen).toHaveLength(0);
    await sink.flush();
    expect(seen.map((r) => [r.tool, r.seq])).toEqual([['x', 1]]);
  });
});

describe('AMEND 1: a refused log never blinds observers', () => {
  it('listening mode (the trial guard refuses actions.append): every core intent still reaches the observers', async () => {
    const seen: string[] = [];
    log().observe((r) => seen.push(r.tool));
    openCore(A);
    log().end(intent(A, 'a'), { status: 'applied', eventTypes: [] });
    log().end(intent(A, 'b'), { status: 'applied', eventTypes: [] });
    actions.refuse = ['TRIAL_METHOD_REFUSED'];
    const running = intent(A, 'running');
    await sink.flush();
    expect(seen).toEqual(['a', 'b']);
    log().end(running, { status: 'applied', eventTypes: [] });
    log().end(intent(A, 'after'), { status: 'applied', eventTypes: [] });
    expect(seen).toEqual(['a', 'b', 'running', 'after']);
    expect(actions.lines).toHaveLength(0);
    expect(actions.appends).toHaveLength(0);
    expect(dbRows()).toHaveLength(0);
    expect(warnings.filter((w) => w.includes('TRIAL_METHOD_REFUSED'))).toHaveLength(1);
  });

  it('headless (D-499): a reader of the song still finds the intents its log did not take, unstored and without a seq', async () => {
    openCore(A);
    log().end(intent(A, 'a'), { status: 'applied', eventTypes: [] });
    actions.refuse = ['TRIAL_METHOD_REFUSED'];
    await sink.flush();
    log().end(intent(A, 'b'), { status: 'applied', eventTypes: [] });
    const page = await log().readPage({ coreProjectRef: A });
    expect(page.rows.map((r) => [r.tool, 'seq' in r, 'unstored' in r, r.status])).toEqual([
      ['a', false, true, 'applied'],
      ['b', false, true, 'applied'],
    ]);
    expect(page.rows.every((r) => r.coreProjectRef === A)).toBe(true);
    expect(dbRows()).toHaveLength(0);
  });

  it('two concurrent ends of a run finalise it once', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's731-runs2-'));
    try {
      const recorder = RunRecorder.resetForTests({ rootDir: root });
      recorder.setSummaryProvider(() => ({}));
      openCore(A);
      const run = await recorder.start({ goalId: null, label: 'r', actor: LOCAL_OWNER_ACTOR, projectId: A });
      log().end(intent(A, 'x'), { status: 'applied', eventTypes: [] });
      const [one, two] = await Promise.all([
        recorder.end({ runId: run.runId, status: 'completed', actor: LOCAL_OWNER_ACTOR }),
        recorder.end({ runId: run.runId, status: 'aborted', actor: LOCAL_OWNER_ACTOR }),
      ]);
      expect(one).toEqual(two);
      expect(one?.status).toBe('completed');
      const lines = fs.readFileSync(path.join(root, run.runId, 'timeline.jsonl'), 'utf8').split('\n').filter((l) => l !== '');
      const ends = lines.map((l) => JSON.parse(l) as { kind: string; phase?: string }).filter((l) => l.kind === 'run' && l.phase === 'ended');
      expect(ends).toHaveLength(1);
      expect(await recorder.end({ runId: run.runId, actor: LOCAL_OWNER_ACTOR })).toBeNull();
    } finally {
      RunRecorder.resetForTests();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("a run's end sends the queue first, so its timeline holds the song's intents", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 's731-runs-'));
    try {
      const recorder = RunRecorder.resetForTests({ rootDir: root });
      recorder.setSummaryProvider(() => ({}));
      openCore(A);
      const run = await recorder.start({ goalId: null, label: 'r', actor: LOCAL_OWNER_ACTOR, projectId: A });
      log().end(intent(A, 'mix_set_level'), { status: 'applied', eventTypes: [] });
      await recorder.end({ runId: run.runId, actor: LOCAL_OWNER_ACTOR });
      const lines = fs.readFileSync(path.join(root, run.runId, 'timeline.jsonl'), 'utf8').split('\n').filter((l) => l !== '');
      const intents = lines.map((l) => JSON.parse(l) as { kind: string; intent?: IntentRecord }).filter((l) => l.kind === 'intent');
      expect(intents.map((l) => [l.intent?.tool, l.intent?.seq])).toEqual([['mix_set_level', 1]]);
    } finally {
      RunRecorder.resetForTests();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ruling 3: consent audit records never go into the song', () => {
  it('a grant, a decision and a revoke on a core song go to the ring: not the song, not the DB', async () => {
    ConsentLedger.resetForTests();
    openCore(A);
    const ledger = ConsentLedger.getInstance();
    const g = ledger.grant({ participantId: 'agent:x', consentClass: 'web', target: 'https://example.org', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR, projectId: A });
    ledger.recordDecision({ consentClass: 'web', granted: true, resolution: 'session-grant', tool: 'web_fetch', requester: LOCAL_OWNER_ACTOR, decider: LOCAL_OWNER_ACTOR, projectId: A, grantId: g.grantId });
    ledger.revoke(g.grantId, LOCAL_OWNER_ACTOR);
    await sink.flush();
    expect(actions.lines).toHaveLength(0);
    expect(dbRows()).toHaveLength(0);
    expect(log().query({ coreProjectRef: A }).map((r) => r.tool)).toEqual(['consent_grant', 'consent_decision']);
    expect(log().query({ projectId: null }).map((r) => r.tool)).toContain('consent_revoke');
    // On a v1 project they are the DB's, as before.
    closeCore();
    ledger.revoke({ participantId: 'agent:x', consentClass: 'web' }, LOCAL_OWNER_ACTOR);
    ledger.grant({ participantId: 'agent:y', consentClass: 'web', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR, projectId: 'legacy-1' });
    expect(dbRows().map((r) => r.tool)).toEqual(['consent_grant']);
  });
});

describe('Q2: an intent still running at the close is labelled open at close', () => {
  it('the close appends it pending with openAtClose; readers get the label', async () => {
    openCore(A);
    intent(A, 'compose_scene');
    await sink.beforeClose();
    expect(actions.lines[0].entry).toMatchObject({ tool: 'compose_scene', status: 'pending', openAtClose: true });
    const rows = await log().read({ coreProjectRef: A });
    expect(rows[0]).toMatchObject({ tool: 'compose_scene', status: 'pending', openAtClose: true });
  });
});

describe('NITs', () => {
  it('no compacted marker while the core would refuse a compaction (the trial guard), and none again after a refusal', async () => {
    const guarded = new CoreIntentSink({ client: () => actions, served: () => true, warn: (l) => warnings.push(l), compactAllowed: () => false, setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>, clearTimer: () => undefined });
    log().setSink(guarded);
    openCoreWith(guarded, A);
    for (let i = 0; i < 10; i++) log().end(intent(A, `t${i}`), { status: 'applied', eventTypes: [] });
    actions.bytes = COMPACT_AT_BYTES + 1;
    await guarded.flush();
    await settle();
    expect(actions.lines.some((l) => l.entry.kind === 'compacted')).toBe(false);
    expect(actions.compacts).toEqual([]);
  });

  it('a refused compaction stops further markers in the session', async () => {
    openCore(A);
    actions.compact = async () => ({ ok: false, errorCode: 'INVALID_PARAMS', error: 'refused (fake)' });
    for (let round = 0; round < 3; round++) {
      // About 1.2 MiB a round (params stay under the 16 KiB cap), so every round would ask the core again.
      for (let i = 0; i < 80; i++) log().end(intent(A, `t${round}${i}`, 'pending', { pad: 'x'.repeat(15_000) }), { status: 'applied', eventTypes: [] });
      actions.bytes = COMPACT_AT_BYTES + 1;
      await sink.flush();
      await settle();
    }
    expect(actions.lines.filter((l) => l.entry.kind === 'compacted')).toHaveLength(1);
  });

  it('actions.info is asked at most once per COMPACT_CHECK_BYTES appended', async () => {
    openCore(A);
    let infos = 0;
    const info = actions.info.bind(actions);
    actions.info = async () => {
      infos++;
      return info();
    };
    for (let i = 0; i < 20; i++) {
      log().end(intent(A, `t${i}`), { status: 'applied', eventTypes: [] });
      await sink.flush();
      await settle();
    }
    expect(infos).toBe(1);
  });

  it('a page the core could not serve is reported, never a silent ok', async () => {
    openCore(A);
    log().end(intent(A, 'queued'), { status: 'applied', eventTypes: [] });
    actions.get = async () => ({ ok: false, errorCode: 'ENGINE_BUSY', error: 'busy (fake)' });
    const page = await log().readPage({ coreProjectRef: A });
    expect(page.failure).toEqual({ errorCode: 'ENGINE_BUSY', error: 'busy (fake)' });
    expect(page.rows.map((r) => [r.tool, 'pending' in r])).toEqual([['queued', true]]);
  });
});

describe('4. batching and backpressure', () => {
  it('a burst queued behind an append in flight goes out in appends of at most 256, one in flight at a time', async () => {
    openCore(A);
    let release: () => void = () => undefined;
    actions.gate = new Promise<void>((r) => { release = r; });
    log().end(intent(A, 'first'), { status: 'applied', eventTypes: [] });
    const first = sink.flush();
    for (let i = 0; i < 500; i++) log().end(intent(A, `fader${i}`), { status: 'applied', eventTypes: [] });
    actions.gate = null;
    release();
    await first;
    await sink.flush();
    expect(actions.appends).toEqual([1, FLUSH_MAX_ENTRIES, 500 - FLUSH_MAX_ENTRIES]);
    expect(actions.maxInFlight).toBe(1);
  });
});

describe('5. the failure policy: dropped with one warn line, never the DB', () => {
  it.each(['TRIAL_METHOD_REFUSED', 'READ_ONLY', 'MODEL_LIMIT_EXCEEDED', 'NO_PROJECT'])('%s', async (code) => {
    openCore(A);
    log().end(intent(A, 'a'), { status: 'applied', eventTypes: [] });
    log().end(intent(A, 'b'), { status: 'applied', eventTypes: [] });
    actions.refuse = [code, code];
    await sink.flush();
    log().end(intent(A, 'c'), { status: 'applied', eventTypes: [] });
    await sink.flush();
    expect(dbRows()).toHaveLength(0);
    expect(warnings.filter((w) => w.includes(code))).toHaveLength(1);
    expect(log().isDurable(A)).toBe(false);
  });

  it('WRITER_BUSY is retried, not dropped', async () => {
    openCore(A);
    log().end(intent(A, 'a'), { status: 'applied', eventTypes: [] });
    actions.refuse = ['WRITER_BUSY'];
    await sink.flush();
    await sink.flush();
    expect(actions.tools()).toEqual(['a']);
    expect(warnings).toEqual([]);
  });
});

describe('6. a core without actions.*', () => {
  it('the ring only: not durable, never the DB', () => {
    served = false;
    openCore(A);
    log().end(intent(A, 'a'), { status: 'applied', eventTypes: [] });
    expect(dbRows()).toHaveLength(0);
    expect(log().isDurable(A)).toBe(false);
    expect(log().query({ coreProjectRef: A }).map((r) => r.tool)).toEqual(['a']);
  });
});

describe('7. compaction at 32 MiB', () => {
  it('past the threshold the app appends a compacted marker and keeps the newest half', async () => {
    openCore(A);
    for (let i = 0; i < 10; i++) log().end(intent(A, `t${i}`), { status: 'applied', eventTypes: [] });
    actions.bytes = COMPACT_AT_BYTES + 1;
    await sink.flush();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(actions.compacts).toEqual([{ through: 5, marker: 11 }]);
    expect(actions.lines.map((l) => l.seq)).toEqual([6, 7, 8, 9, 10, 11]);
    expect(actions.lines.at(-1)?.entry).toEqual({ kind: 'compacted', droppedThrough: 5 });
    const rows = await log().read({ coreProjectRef: A });
    expect(rows.at(-1)?.tool).toBe('(compacted)');
  });
});

describe('8. v1 (the legacy engine) unchanged', () => {
  it('with no core project every intent is the DB\'s, as before', () => {
    const h = intent('legacy-1', 'dsl_track_mute');
    log().recordUndo(h, { inverse: { calls: [] } });
    log().end(h, { status: 'applied', eventTypes: ['track:mute-changed'] });
    log().begin({ projectId: null, actor: LOCAL_OWNER_ACTOR, tool: 'consent_revoke', params: {}, status: 'applied' });
    expect(dbRows()).toEqual([
      { tool: 'dsl_track_mute', project_id: 'legacy-1', status: 'applied' },
      { tool: 'consent_revoke', project_id: null, status: 'applied' },
    ]);
    expect(h.dest).toBeUndefined();
    expect(actions.lines).toHaveLength(0);
  });

  it('another core project opened after A starts a new session (B never reads A\'s queue)', async () => {
    openCore(A);
    log().end(intent(A, 'a'), { status: 'applied', eventTypes: [] });
    closeCore();
    openCore(B);
    log().end(intent(B, 'b'), { status: 'applied', eventTypes: [] });
    await sink.flush();
    expect(actions.tools()).toEqual(['b']);
    expect(warnings.some((w) => /never reached its log/.test(w))).toBe(true);
  });
});
