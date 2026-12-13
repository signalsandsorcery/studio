/**
 * @jest-environment node
 *
 * S-392: the run tools through the real registry (temp-dir recorder): the caller's Actor is the run's starter,
 * run:started / run:ended are emitted (event contract), refusals for unknown / closed runs and a bad status, and the
 * manifest shape (deferred, readOnly reads, `sas runs …` commands).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'legacy-p1', name: 'P1' }) },
}));

import { runTools, run_start, run_end, run_get, run_list } from '../run-tools';
import { ToolRegistry } from '../../services/tool-registry';
import { RunRecorder } from '../../services/run-recorder';
import { IntentLog, MemoryIntentStore } from '../../services/intent-log';
import { EventStream } from '../../services/event-stream';
import { ConsentLedger } from '../../services/consent-ledger';
import type { Actor } from '../../../shared/types/actor';

const AGENT: Actor = { participantId: 'door:abc', kind: 'agent', surface: 'cli', verified: true };

describe('run tools (S-392)', () => {
  let root: string;
  let registry: ToolRegistry;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-run-tools-'));
    RunRecorder.resetForTests({ rootDir: root });
    IntentLog.resetForTests(new MemoryIntentStore());
    EventStream.resetForTests({ streamId: 'rt' });
    ConsentLedger.resetForTests();
    registry = ToolRegistry.getInstance();
    registry.clear();
    registry.registerAll(runTools, { scope: 'project' });
  });
  afterEach(() => {
    RunRecorder.resetForTests();
    registry.clear();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('manifest shape: deferred, reads are readOnly, writes declare their events, cli commands generate `sas runs …`', () => {
    expect(runTools.every((t) => t.deferLoading === true)).toBe(true);
    expect([run_get.readOnly, run_list.readOnly]).toEqual([true, true]);
    expect(run_start.emits).toEqual(['run:started']);
    expect(run_end.emits).toEqual(['run:ended']);
    expect(runTools.map((t) => t.cli?.command)).toEqual(['runs start', 'runs end', 'runs get', 'runs list']);
  });

  it('start (as the caller) → get → end; the project and the starter are recorded', async () => {
    const started = await registry.execute('run_start', { goalId: 'goal_9', label: 'x' }, { actor: AGENT });
    expect(started).toMatchObject({ success: true, events: [{ type: 'run:started', actor: AGENT }] });
    const runId = (started.changes as { runId: string }).runId;
    expect(started.nextSteps?.[0]).toMatchObject({ cli: `sas run_end --run-id ${runId}` });
    const got = await registry.execute('run_get', { runId, timeline: true }, { actor: AGENT });
    expect(got.changes).toMatchObject({
      run: { runId, goalId: 'goal_9', projectId: 'legacy-p1', startedBy: AGENT, status: 'open' },
    });
    const lines = (got.changes as { timeline: { lines: Array<{ kind: string; event?: { type: string }; intent?: { tool: string } }> } }).timeline.lines;
    expect(lines.map((l) => l.kind)).toEqual(['run', 'event', 'intent']);
    expect(lines[1].event?.type).toBe('run:started');
    expect(lines[2].intent?.tool).toBe('run_start');
    const ended = await registry.execute('run_end', { runId, status: 'failed', note: 'n' }, { actor: AGENT });
    expect(ended).toMatchObject({ success: true, changes: { status: 'failed' }, events: [{ type: 'run:ended', payload: { runId, status: 'failed' } }] });
    const list = await registry.execute('run_list', {}, { actor: AGENT });
    expect(list.changes).toMatchObject({ runs: [{ runId, status: 'failed' }], open: [] });
  });

  it('refuses unknown runs, closed runs and a bad status', async () => {
    expect(await registry.execute('run_end', { runId: 'run_nope' })).toMatchObject({ success: false, error: 'run_not_found' });
    expect(await registry.execute('run_get', { runId: '../x' })).toMatchObject({ success: false, error: 'run_not_found' });
    const runId = ((await registry.execute('run_start', {})).changes as { runId: string }).runId;
    expect(await registry.execute('run_end', { runId, status: 'meh' })).toMatchObject({ success: false });
    expect(RunRecorder.getInstance().isOpen(runId)).toBe(true);
    expect((await registry.execute('run_end', { runId })).success).toBe(true);
    expect(await registry.execute('run_end', { runId })).toMatchObject({ success: false, error: 'run_not_open', changes: { status: 'completed' } });
  });
});
