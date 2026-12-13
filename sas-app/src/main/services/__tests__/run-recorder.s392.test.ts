/**
 * @jest-environment node
 *
 * S-392: RunRecorder v0 in a temp dir — the run directory (metadata, before / after, timeline.jsonl of intents and
 * events tagged `attributed`), run grants ending with the run, interrupted runs, and count-capped retention.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RunRecorder, RUNS_MAX_RETAINED, defaultRunsRoot, isValidRunId } from '../run-recorder';
import { IntentLog, MemoryIntentStore } from '../intent-log';
import { EventStream } from '../event-stream';
import { DomainEventBus } from '../domain-event-bus';
import { ConsentLedger } from '../consent-ledger';
import { pinnedCheckpointIds, pinnedCheckpointOwners } from '../checkpoint-pins';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { LOCAL_OWNER_ACTOR, type Actor } from '../../../shared/types/actor';
import { agentRecordsDirUnder } from '../../../shared/paths';

const AGENT: Actor = { participantId: 'door:abc', kind: 'agent', surface: 'cli', verified: true };

function readLines(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l: string) => l !== '')
    .map((l: string) => JSON.parse(l) as Record<string, unknown>);
}

describe('RunRecorder (S-392)', () => {
  let root: string;
  let recorder: RunRecorder;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-runs-'));
    recorder = RunRecorder.resetForTests({ rootDir: root });
    IntentLog.resetForTests(new MemoryIntentStore());
    EventStream.resetForTests({ streamId: 'runs' });
    ConsentLedger.resetForTests();
  });
  afterEach(() => {
    RunRecorder.resetForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('the default root is SAS_RUNS_DIR (jest points it at a temp dir), never the real home in tests', () => {
    expect(defaultRunsRoot({ SAS_RUNS_DIR: '/x/runs' })).toBe('/x/runs');
    // Without the override: `runs/` in the agent records folder (~/.signals-and-sorcery on macOS; XDG state on Linux).
    expect(defaultRunsRoot({})).toBe(path.join(agentRecordsDirUnder(os.homedir()), 'runs'));
    if (process.platform !== 'linux') expect(defaultRunsRoot({})).toBe(path.join(os.homedir(), '.signals-and-sorcery', 'runs'));
    expect(process.env.SAS_RUNS_DIR).toBeTruthy();
    expect(process.env.SAS_RUNS_DIR).not.toContain(path.join('.signals-and-sorcery', 'runs'));
  });

  it('start writes metadata + before; the span records intents and events, attributed by actor.runId; end writes after', async () => {
    recorder.setSummaryProvider((projectId: string | null) => ({ projectId, scenes: 2 }));
    const meta = await recorder.start({ goalId: 'goal_7', label: 'pass 1', actor: AGENT, projectId: 'p1' });
    expect(isValidRunId(meta.runId)).toBe(true);
    expect(recorder.isOpen(meta.runId)).toBe(true);
    const dir = path.join(root, meta.runId);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8'))).toMatchObject({
      runId: meta.runId,
      goalId: 'goal_7',
      label: 'pass 1',
      status: 'open',
      projectId: 'p1',
      startedBy: AGENT,
    });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'before.json'), 'utf8'))).toEqual({ projectId: 'p1', scenes: 2 });

    // An attributed intent (the agent's, in this run) and an unattributed one (the owner's, during the span).
    const log = IntentLog.getInstance();
    const h = log.begin({ projectId: 'p1', actor: { ...AGENT, runId: meta.runId }, tool: 'dsl_track_volume', params: { db: -3 }, status: 'pending' });
    log.end(h, { status: 'applied', eventTypes: ['track:volume-changed'] });
    log.begin({ projectId: 'p1', actor: LOCAL_OWNER_ACTOR, tool: 'scene_rename', params: {}, status: 'refused', error: 'no' });
    DomainEventBus.getInstance().emit(
      makeDomainEvent('scene:activated', { sceneId: 's1' }, { actor: { ...AGENT, runId: meta.runId } })
    );

    const ended = await recorder.end({ runId: meta.runId, status: 'completed', note: 'done', actor: AGENT });
    expect(ended).toMatchObject({ status: 'completed', note: 'done', endedBy: AGENT });
    expect(recorder.isOpen(meta.runId)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'after.json'), 'utf8'))).toEqual({ projectId: 'p1', scenes: 2 });

    const lines = readLines(path.join(dir, 'timeline.jsonl'));
    expect(lines.map((l) => l.kind)).toEqual(['run', 'intent', 'intent', 'event', 'run']);
    expect(lines[1]).toMatchObject({ attributed: true, intent: { tool: 'dsl_track_volume', status: 'applied' } });
    expect(lines[2]).toMatchObject({ attributed: false, intent: { tool: 'scene_rename', status: 'refused' } });
    expect(lines[3]).toMatchObject({ attributed: true, event: { type: 'scene:activated', seq: expect.any(Number) } });
    expect(lines[4]).toMatchObject({ phase: 'ended', status: 'completed' });

    // After the run closes, nothing more is recorded (and the recorder stopped listening).
    DomainEventBus.getInstance().emit(makeDomainEvent('scene:activated', { sceneId: 's2' }));
    expect(readLines(path.join(dir, 'timeline.jsonl'))).toHaveLength(5);
    expect(recorder.timeline(meta.runId, { since: 3, limit: 1 })).toMatchObject({ next: 4, total: 5, lines: [{ kind: 'event' }] });
    expect(recorder.get(meta.runId)).toMatchObject({ status: 'completed', timelineLines: 5 });
  });

  it('ending a run drops its run-scoped consent grants', async () => {
    const meta = await recorder.start({ actor: AGENT, projectId: null });
    ConsentLedger.getInstance().grant({ participantId: AGENT.participantId, consentClass: 'web', scope: 'run', runId: meta.runId, grantedBy: LOCAL_OWNER_ACTOR });
    expect(ConsentLedger.getInstance().listGrants()).toHaveLength(1);
    await recorder.end({ runId: meta.runId, actor: AGENT });
    expect(ConsentLedger.getInstance().listGrants()).toHaveLength(0);
  });

  it('end of an unknown run is null; a run left open by a previous boot reads interrupted; ids are validated', async () => {
    expect(await recorder.end({ runId: 'run_nope', actor: AGENT })).toBeNull();
    const meta = await recorder.start({ actor: AGENT, projectId: null });
    const fresh = RunRecorder.resetForTests({ rootDir: root });
    expect(fresh.isOpen(meta.runId)).toBe(false);
    expect(fresh.get(meta.runId)?.status).toBe('interrupted');
    expect(fresh.get('../etc')).toBeNull();
    expect(fresh.timeline('../etc')).toBeNull();
  });

  it('a summary provider that throws still yields a summary with the error', async () => {
    recorder.setSummaryProvider(() => {
      throw new Error('db gone');
    });
    const meta = await recorder.start({ actor: AGENT, projectId: 'p1' });
    const before = JSON.parse(fs.readFileSync(path.join(root, meta.runId, 'before.json'), 'utf8')) as Record<string, unknown>;
    expect(before).toMatchObject({ projectId: 'p1', summaryError: 'db gone' });
    await recorder.end({ runId: meta.runId, actor: AGENT });
  });

  it('a run pins checkpoints through the prune seam (per project, kept after the run ends)', async () => {
    expect(pinnedCheckpointOwners()).toContain('runs');
    const meta = await recorder.start({ actor: AGENT, projectId: 'p1' });
    expect(recorder.pinCheckpoint(meta.runId, 'cp-1')).toBe(true);
    expect(recorder.pinCheckpoint(meta.runId, 'cp-1')).toBe(true);
    expect(recorder.pinCheckpoint('run_nope', 'cp-2')).toBe(false);
    await recorder.end({ runId: meta.runId, actor: AGENT });
    expect(recorder.pinCheckpoint(meta.runId, 'cp-3')).toBe(false);
    expect(recorder.get(meta.runId)?.pinnedCheckpointIds).toEqual(['cp-1']);
    expect([...(pinnedCheckpointIds('p1') ?? [])]).toEqual(['cp-1']);
    expect([...(pinnedCheckpointIds('p2') ?? [])]).toEqual([]);
  });

  it('retention keeps the newest RUNS_MAX_RETAINED closed runs and never an open one', async () => {
    // Seed closed runs on disk directly (old start times), plus one open run.
    for (let i = 0; i < RUNS_MAX_RETAINED + 3; i++) {
      const id = `run_old-${String(i).padStart(3, '0')}`;
      fs.mkdirSync(path.join(root, id));
      fs.writeFileSync(
        path.join(root, id, 'metadata.json'),
        JSON.stringify({ runId: id, status: 'completed', startedAt: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z` })
      );
    }
    const open = await recorder.start({ actor: AGENT, projectId: null });
    const left = fs.readdirSync(root).filter((n: string) => n.startsWith('run_'));
    expect(left).toContain(open.runId);
    expect(left).toHaveLength(RUNS_MAX_RETAINED + 1);
    // The three oldest went.
    expect(left).not.toContain('run_old-000');
    expect(left).not.toContain('run_old-002');
    expect(left).toContain('run_old-003');
    await recorder.end({ runId: open.runId, actor: AGENT });
    expect(recorder.list(1000)).toHaveLength(RUNS_MAX_RETAINED + 1);
  });
});
