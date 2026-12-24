/**
 * @jest-environment node
 *
 * S-487 (L5 S4, doc 12 §4 Execution and Listing): the registry's core-project gate, over the fake core.
 *
 *   - flag off / no core project: every tool runs its legacy handler exactly as before; the core-only tools are
 *     hidden and refused (the legacy pin);
 *   - core project: an `unsupported` tool is refused before any handler; a `route: 'core'` tool runs its core handler
 *     (never the legacy one) with the C-9 actor and the D26 group; a read-only document refuses writes up front; the
 *     intent log records the core seqs; the listings agree (HTTP /actions, MCP, host.listAppTools all list here).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import type { Actor } from '../../../shared/types/actor';
import { FakeCore, coreState, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { __resetProjectTransitionGuardForTesting, runExclusiveProjectTransition } from '../project-transition-guard';
import { setCurrentCoreProject, updateCurrentCoreProject } from '../core-project-state';
import { recording_audio_delete, recording_session_retire } from '../../tools/recording-tools';
import * as approvals from '../approval-gate';
import { getSharedEngine } from '../../../audio-engine/engine-client';
import { IDS } from './fixtures/core-s3-transcripts';
import { coreDocumentTools } from '../../tools/core-document-tools';
import { RunRecorder } from '../run-recorder';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

function legacyTool(name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition & { handler: jest.Mock<() => Promise<OperationResult>> } {
  const handler = jest.fn(async (): Promise<OperationResult> => ({ success: true, action: name, message: 'legacy ran' }));
  return {
    name,
    description: `${name} (test)`,
    inputSchema: { type: 'object', properties: { trackId: { type: 'string' }, mute: { type: 'boolean' } }, required: [] },
    handler,
    ...extra,
  } as ToolDefinition & { handler: jest.Mock<() => Promise<OperationResult>> };
}

const agentRun = (runId: string): Actor => ({ participantId: 'anonymous:http', kind: 'agent', surface: 'http', verified: false, runId });

/** An OPEN run (re-read NS3: only an open run groups as a plan and refuses an in-run undo). */
async function openRun(): Promise<string> {
  const meta = await RunRecorder.getInstance().start({ actor: agentRun('x'), projectId: null, label: 'test' });
  return meta.runId;
}

let registry: ToolRegistry;
let tools: Record<string, ReturnType<typeof legacyTool>>;

beforeEach(() => {
  jest.spyOn(Math, 'random').mockReturnValue(0.99);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  RunRecorder.resetForTests({ rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s487-runs-')) });
  registry = ToolRegistry.getInstance();
  registry.clear();
  tools = {
    db_query: legacyTool('db_query'),
    dsl_track_mute: legacyTool('dsl_track_mute'),
    dsl_list_tracks: legacyTool('dsl_list_tracks', { readOnly: true }),
    settings_get: legacyTool('settings_get', { readOnly: true }),
    'plugin:sas-drum:shuffle': legacyTool('plugin:sas-drum:shuffle'),
    user_undo: legacyTool('user_undo'),
    fs_write_file: legacyTool('fs_write_file'),
  };
  for (const t of Object.values(tools)) registry.register(t);
  registry.registerAll(coreDocumentTools);
});

afterEach(() => {
  __resetProjectTransitionGuardForTesting();
  uninstallFakeCore();
  registry.clear();
  jest.restoreAllMocks();
});

describe('recorded audio belongs to the opening that requested removal', () => {
  const previous = process.env.SAS_STORE_RECORDING;
  const sessionId = 'a'.repeat(32);
  const dispatch = jest.fn(async () => ({ ok: true, data: { complete: true } }));
  beforeEach(() => {
    process.env.SAS_STORE_RECORDING = '1';
    installFakeCore();
    registry.registerAll([recording_audio_delete, recording_session_retire]);
    dispatch.mockReset().mockResolvedValue({ ok: true, data: { complete: true } });
    jest.mocked(getSharedEngine).mockResolvedValue({ recStoreCall: dispatch } as never);
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.SAS_STORE_RECORDING;
    else process.env.SAS_STORE_RECORDING = previous;
    jest.mocked(getSharedEngine).mockReset().mockRejectedValue(new Error('the legacy engine was called'));
  });

  it.each(['different', 'reopened', 'closed'])('rejects a delayed approval after the original project is %s', async (change) => {
    const approval = jest.spyOn(approvals, 'requireToolApproval').mockImplementationOnce(async () => {
      setCurrentCoreProject(null);
      if (change !== 'closed') setCurrentCoreProject(coreState(change === 'different' ? { id: 'other' } : {}));
      return { approved: true };
    });
    const result = await registry.execute('recording_audio_delete', { sessionId });
    expect(approval).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: 'RECORDING_PROJECT_CHANGED' });
  });

  it.each(['recording_audio_delete', 'recording_session_retire'])('rechecks %s after acquiring the engine', async (name) => {
    jest.spyOn(approvals, 'requireToolApproval').mockResolvedValue({ approved: true });
    jest.mocked(getSharedEngine).mockImplementationOnce(async () => {
      setCurrentCoreProject(coreState());
      return { recStoreCall: dispatch } as never;
    });
    const result = await registry.execute(name, { sessionId });
    expect(dispatch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: 'RECORDING_PROJECT_CHANGED' });
  });

  it('never confirms deletion from a cached result of an earlier opening', async () => {
    const approve = jest.spyOn(approvals, 'requireToolApproval').mockResolvedValue({ approved: true });
    const params = { sessionId, idempotencyKey: 'one-removal' };
    const remove = () => registry.execute('recording_audio_delete', params);
    await Promise.all([remove(), remove()]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    setCurrentCoreProject(null);
    setCurrentCoreProject(coreState());
    dispatch.mockResolvedValueOnce({ ok: false, error: 'New opening refused', errorCode: 'STORE_BLOCKED' } as never);
    expect((await remove()).success).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenCalledTimes(3);
    expect((await registry.execute('recording_audio_delete', { sessionId })).success).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it('accepts a metadata update while waiting and dispatches just once', async () => {
    jest.spyOn(approvals, 'requireToolApproval').mockImplementationOnce(async () => {
      updateCurrentCoreProject({ name: 'Renamed' });
      return { approved: true };
    });
    expect((await registry.execute('recording_audio_delete', { sessionId })).success).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith('recStore.deleteAudio', { sid: sessionId });
  });

  it('preserves a refusal even when the project changes', async () => {
    jest.spyOn(approvals, 'requireToolApproval').mockImplementationOnce(async () => {
      setCurrentCoreProject(null);
      return { approved: false, reason: 'Declined' };
    });
    expect((await registry.execute('recording_audio_delete', { sessionId })).error).toBe('Declined');
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('no core project open (the legacy pin)', () => {
  it('runs every legacy handler and lists the legacy set unchanged', async () => {
    const r = await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { provenance: 'user' });
    expect(r).toEqual(expect.objectContaining({ success: true, message: 'legacy ran' }));
    expect(tools.dsl_track_mute.handler).toHaveBeenCalledTimes(1);
    expect((await registry.execute('db_query', {})).success).toBe(true);
    const names = registry.listTools({ includeDeferred: true }).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['db_query', 'dsl_track_mute', 'settings_get', 'plugin:sas-drum:shuffle']));
    expect(names).not.toContain('project_document_read');
    expect(names).not.toContain('project_intent_log');
    expect(registry.listTools({ includeDeferred: true }).some((t) => t.unavailable !== undefined)).toBe(false);
  });

  it('hides and refuses the core-only tools', async () => {
    const r = await registry.execute('project_document_read', {});
    expect(r).toEqual(expect.objectContaining({ success: false, error: 'unsupported_in_core_project' }));
  });
});

describe('a core project open', () => {
  it('refuses an unsupported tool before its handler runs, and logs the refusal', async () => {
    installFakeCore();
    for (const name of ['db_query', 'plugin:sas-drum:shuffle']) {
      const r = await registry.execute(name, {}, { provenance: 'agent' });
      expect(r.success).toBe(false);
      expect(r.error).toBe('unsupported_in_core_project');
      expect(r.remediation?.retryable).toBe(false);
      expect(tools[name]?.handler).not.toHaveBeenCalled();
    }
    const refused = IntentLog.getInstance().query({});
    expect(refused.map((i) => [i.tool, i.status])).toEqual([
      ['db_query', 'refused'],
      ['plugin:sas-drum:shuffle', 'refused'],
    ]);
  });

  it('runs a core-routed tool on the core (never its legacy handler) and records the core seq', async () => {
    const fake = installFakeCore();
    const r = await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { provenance: 'user' });
    expect(r).toEqual(expect.objectContaining({ success: true }));
    expect(r.changes).toEqual(expect.objectContaining({ trackId: IDS.bass, muted: true, coreSeq: 4 }));
    expect(r.events?.map((e) => e.type)).toEqual(['track:mute-changed']);
    expect(tools.dsl_track_mute.handler).not.toHaveBeenCalled();
    const [sent] = fake.submits();
    const [logged] = IntentLog.getInstance().query({});
    expect(sent).toEqual({ command: 'mix.setMute', params: { strip: IDS.bass, muted: true }, actor: 'app', group: `plan:call-${logged?.intentId}` });
    // Re-read NB1: project_id stays NULL (the FK holds); the core ref is recorded beside it.
    expect(logged?.projectId).toBeNull();
    expect(logged?.coreProjectRef).toBe(coreState().id);
    expect(logged).toEqual(expect.objectContaining({ tool: 'dsl_track_mute', status: 'applied', coreSeqs: [4] }));
  });

  it('an open agent run is one plan step: its actor is agent:<runId>, its group plan:<runId>', async () => {
    const fake = installFakeCore();
    const run9 = await openRun();
    await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { actor: agentRun(run9) });
    await registry.execute('dsl_track_mute', { trackId: IDS.lead, mute: true }, { actor: agentRun(run9) });
    expect(fake.submits().map((s) => [s.actor, s.group])).toEqual([
      [`agent:${run9}`, `plan:${run9}`],
      [`agent:${run9}`, `plan:${run9}`],
    ]);
    // One undo reverts the whole run.
    const { stepCore } = await import('../core-write-context');
    const u = await stepCore(true);
    expect(u.ok && u.data.steps).toEqual([4, 5]);
  });

  it('a caller gesture token groups calls; the CLI and MCP doors carry their own actors', async () => {
    const fake = installFakeCore();
    await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { provenance: 'user', coreGroup: 'fader:bass:1' });
    await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: false }, { provenance: 'cli' });
    await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { actor: { participantId: 'mcp', kind: 'agent', surface: 'mcp', verified: false } });
    expect(fake.submits().map((s) => [s.actor, typeof s.group === 'string' ? s.group.split('-')[0] : null])).toEqual([
      ['app', 'fader:bass:1'],
      ['cli', 'plan:call'],
      ['mcp', 'plan:call'],
    ]);
  });

  it('maps a core refusal (SEQ_CONFLICT) to the registry envelope', async () => {
    const fake = installFakeCore();
    fake.failNext = { errorCode: 'SEQ_CONFLICT', error: 'baseSeq 3 is not the document\'s seq 5', details: { seq: 5 } };
    const r = await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true });
    expect(r).toEqual(expect.objectContaining({ success: false, error: 'concurrent_mutation_rejected' }));
    expect(r.remediation?.category).toBe('concurrent_mutation_rejected');
    expect(IntentLog.getInstance().query({})[0]).toEqual(expect.objectContaining({ status: 'failed' }));
  });

  it('a read-only document refuses writes up front and still serves reads', async () => {
    const fake = installFakeCore(new FakeCore(), { readOnly: true, mode: 'reader', readOnlyWhy: 'formatNewer' });
    const w = await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true });
    expect(w).toEqual(expect.objectContaining({ success: false, error: 'read_only_project' }));
    expect(fake.calls).toEqual([]);
    const r = await registry.execute('dsl_list_tracks', {});
    expect(r.success).toBe(true);
    expect((r.changes?.tracks as unknown[]).length).toBe(5);
    // A machine tool runs unchanged.
    expect((await registry.execute('settings_get', {})).message).toBe('legacy ran');
  });

  it('lists the core-mode set; tool_search\'s listing marks the unsupported ones', () => {
    installFakeCore();
    const names = registry.listTools({ includeDeferred: true }).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['dsl_track_mute', 'dsl_list_tracks', 'settings_get', 'project_document_read', 'project_intent_log']));
    expect(names).not.toContain('db_query');
    expect(names).not.toContain('plugin:sas-drum:shuffle');
    const all = registry.listTools({ includeDeferred: true, includeUnavailable: true });
    expect(all.find((t) => t.name === 'db_query')?.unavailable).toMatch(/database/);
    expect(all.find((t) => t.name === 'dsl_track_mute')?.unavailable).toBeUndefined();
  });

  it('serves the core-only reads', async () => {
    installFakeCore();
    const run2 = await openRun();
    await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { actor: agentRun(run2) });
    const doc = await registry.execute('project_document_read', { path: `track:${IDS.bass}` });
    expect(doc.changes).toEqual(expect.objectContaining({ seq: 4, track: expect.objectContaining({ id: IDS.bass, muted: true }) }));
    const log = await registry.execute('project_intent_log', { fromSeq: 1 });
    expect(log.changes?.entries).toEqual([expect.objectContaining({ seq: 4, actor: `agent:${run2}`, group: `plan:${run2}` })]);
  });

  it('B1: a write that waited out a switch to a core project is refused, never run by the legacy handler', async () => {
    let finish: () => void = () => undefined;
    const opening = runExclusiveProjectTransition('open-file', 'test open', () => new Promise<void>((r) => (finish = r)));
    const waiting = registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { provenance: 'agent' });
    await Promise.resolve();
    const fake = installFakeCore(); // the open lands a core project
    finish();
    await opening;
    const r = await waiting;
    expect(r).toEqual(expect.objectContaining({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' }));
    expect(r.remediation?.retryable).toBe(false);
    expect(tools.dsl_track_mute.handler).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });

  it('B1: the reverse (a core call landing on legacy, or on another core project) is refused too', async () => {
    installFakeCore();
    let finish: () => void = () => undefined;
    const opening = runExclusiveProjectTransition('open', 'test switch', () => new Promise<void>((r) => (finish = r)));
    const waiting = registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { provenance: 'agent' });
    await Promise.resolve();
    setCurrentCoreProject(coreState({ id: 'core:/Users/someone/Music/Other.sasproject', path: '/Users/someone/Music/Other.sasproject' }));
    finish();
    await opening;
    expect((await waiting).error).toBe('PROJECT_CHANGED_WHILE_WAITING');
  });

  it('S2: an agent\'s own user_undo inside its run is refused; the user can undo the run afterwards', async () => {
    const fake = installFakeCore();
    const run4 = await openRun();
    await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { actor: agentRun(run4) });
    const inRun = await registry.execute('user_undo', {}, { actor: agentRun(run4) });
    expect(inRun).toEqual(expect.objectContaining({ success: false, error: 'undo_in_run' }));
    expect(inRun.message).toMatch(/undo is available to the user after the run; make the inverse edit instead/);
    expect(fake.calls.filter((c) => c.method === 'intent.undo')).toEqual([]);
    const byUser = await registry.execute('user_undo', {}, { provenance: 'user' });
    expect(byUser.success).toBe(true);
    expect(fake.calls.filter((c) => c.method === 'intent.undo').map((c) => c.params)).toEqual([{ actor: 'app' }]); // never a group
  });

  it('S2: a panel agent turn with a runId (the chat plugin) is one plan step', async () => {
    const fake = installFakeCore();
    const turnId = await openRun(); // the chat plugin opens a run per turn (run_start / run_end; SDK follow-up)
    const turn: Actor = { participantId: 'plugin:sas-chat', kind: 'agent', surface: 'plugin', verified: true, runId: turnId };
    await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { actor: turn });
    fake.now += 60_000;
    await registry.execute('dsl_track_mute', { trackId: IDS.lead, mute: true }, { actor: turn });
    expect(fake.submits().map((s) => [s.actor, s.group])).toEqual([
      ['plugin:sas-chat', `plan:${turnId}`],
      ['plugin:sas-chat', `plan:${turnId}`],
    ]);
  });

  describe('one request to the chat', () => {
    /** Names of steps outlive a test, by number: each test counts from its own. */
    let openings = 0;
    const openSong = (): ReturnType<typeof installFakeCore> => {
      const fake = new FakeCore();
      fake.seq = 1_000 * ++openings;
      return installFakeCore(fake);
    };
    const turn = (runId: string, request: string, at?: number) => ({
      actor: { participantId: 'plugin:sas-chat', kind: 'agent', surface: 'plugin', verified: true, runId } as Actor, coreAsked: { request, at },
    });
    const undone = (fake: ReturnType<typeof installFakeCore>): unknown[] => fake.calls.filter((c) => c.method === 'intent.undo');

    it('is one Undo step, called by the request whatever its calls are called', async () => {
      const fake = openSong();
      const asked = turn('run_one', 'mute the bass and the lead');
      await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, asked);
      fake.now += 60_000;
      await registry.execute('dsl_track_mute', { trackId: IDS.lead, mute: true }, asked);
      const seqs = fake.submits().length;
      const step = await registry.execute('user_undo', {}, { provenance: 'user' });
      expect(step.changes).toMatchObject({ label: 'mute the bass and the lead' });
      expect((step.changes as { steps: number[] }).steps).toHaveLength(seqs);
      expect(seqs).toBe(2);
    });

    it('is two steps around an edit made by hand in between, each called by the request, the newest first', async () => {
      openSong();
      const asked = turn('run_one', 'mute the bass and the lead');
      const byHand = { provenance: 'user' as const };
      await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, asked);
      await registry.execute('dsl_track_mute', { trackId: IDS.lead, mute: true }, byHand);
      await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: false }, asked);
      const undone: unknown[] = [];
      for (let i = 0; i < 3; i++) undone.push((await registry.execute('user_undo', {}, byHand)).changes);
      expect(undone.map((step) => (step as { label: string }).label)).toEqual(['mute the bass and the lead', 'Mute track', 'mute the bass and the lead']);
    });

    it('asked to undo, leaves alone what was changed by hand after it was asked', async () => {
      const fake = openSong();
      const byHand = { provenance: 'user' as const };
      await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, byHand);
      const asked = turn('run_two', 'undo that', fake.now);
      fake.now += 2_000;
      await registry.execute('dsl_track_mute', { trackId: IDS.lead, mute: true }, byHand);
      const refused = await registry.execute('user_undo', {}, asked);
      expect(refused).toMatchObject({ success: false, error: 'changed_since_asked' });
      expect(refused.message).toContain('Mute track');
      expect(undone(fake)).toHaveLength(0);
      await registry.execute('user_undo', {}, byHand);
      expect(await registry.execute('user_undo', {}, asked)).toMatchObject({ success: true, changes: { label: 'Mute track' } });
    });

    it('asked to undo, does nothing when an edit lands while it looks', async () => {
      const fake = openSong();
      await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { provenance: 'user' });
      const history = fake.coreIntentHistory.bind(fake);
      jest.spyOn(fake, 'coreIntentHistory').mockImplementation(async (params) => {
        const seen = await history(params);
        fake.seq++;
        return seen;
      });
      expect(await registry.execute('user_undo', {}, turn('run_two', 'undo that', fake.now))).toMatchObject({ success: false });
      expect(await fake.coreIntentHistory({ limit: 1 })).toMatchObject({ data: { undoDepth: 1 } });
    });

    it('takes back the request before it when asked to, and never its own work', async () => {
      const fake = openSong();
      await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, turn('run_one', 'mute the bass'));
      const next = turn('run_two', 'undo that and mute the lead');
      const step = await registry.execute('user_undo', {}, next);
      expect(step).toMatchObject({ success: true, changes: { label: 'mute the bass' } });
      expect(undone(fake)).toHaveLength(1);
      await registry.execute('dsl_track_mute', { trackId: IDS.lead, mute: true }, next);
      expect(await registry.execute('user_undo', {}, next)).toMatchObject({ success: false, error: 'undo_in_run' });
      expect(undone(fake)).toHaveLength(1);
    });
  });

  it('N5: fs_write_file into the open package is refused; elsewhere it runs', async () => {
    installFakeCore();
    const inside = await registry.execute('fs_write_file', { path: `${coreState().path}/project.json`, content: '{}' }, { provenance: 'agent' });
    expect(inside).toEqual(expect.objectContaining({ success: false, error: 'write_inside_core_package' }));
    expect(tools.fs_write_file.handler).not.toHaveBeenCalled();
    expect((await registry.execute('fs_write_file', { path: '/Users/someone/Desktop/notes.txt', content: 'x' }, { provenance: 'agent' })).success).toBe(true);
  });

  it('NS3: a human carrying a run id, or an ENDED run, is neither refused an undo nor grouped as a plan', async () => {
    const fake = installFakeCore();
    const human: Actor = { participantId: 'local:owner', kind: 'human', surface: 'cli', verified: false, runId: 'run_stale' };
    await registry.execute('dsl_track_mute', { trackId: 'Bass', mute: true }, { actor: human });
    const undone = await registry.execute('user_undo', {}, { actor: human });
    expect(undone.success).toBe(true);
    const ended = await openRun();
    await RunRecorder.getInstance().end({ runId: ended, actor: agentRun(ended) });
    await registry.execute('dsl_track_mute', { trackId: IDS.lead, mute: true }, { actor: agentRun(ended) });
    expect(fake.submits().map((x) => String(x.group).startsWith('plan:call-'))).toEqual([true, true]);
    expect((await registry.execute('user_undo', {}, { actor: agentRun(ended) })).success).toBe(true);
  });

  it('NS4: shell_exec is refused when its cwd, a relative or bare argument, or an --opt=value names the package', async () => {
    const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s487-pkg-'));
    const parent = path.dirname(pkg);
    const name = path.basename(pkg);
    fs.mkdirSync(path.join(pkg, 'audio'));
    const link = path.join(os.tmpdir(), `${name}-link`);
    fs.symlinkSync(pkg, link);
    installFakeCore(new FakeCore(), { path: pkg });
    tools.shell_exec = legacyTool('shell_exec');
    registry.register(tools.shell_exec);
    const refused = async (p: Record<string, unknown>): Promise<string | undefined> => (await registry.execute('shell_exec', p, { provenance: 'agent' })).error;
    expect(await refused({ command: 'ls', cwd: pkg })).toBe('write_inside_core_package');
    expect(await refused({ command: 'ffmpeg', cwd: parent, args: ['-i', 'in.wav', `${name}/audio/x.wav`] })).toBe('write_inside_core_package');
    expect(await refused({ command: 'mv', cwd: parent, args: [name, 'Old'] })).toBe('write_inside_core_package');
    expect(await refused({ command: 'tool', cwd: '/', args: [`--output=${pkg}/x`] })).toBe('write_inside_core_package');
    expect(await refused({ command: 'cp', cwd: '/', args: ['a', `${link}/audio/y`] })).toBe('write_inside_core_package'); // symlink
    if (process.platform === 'darwin') expect(await refused({ command: 'cp', cwd: '/', args: ['a', pkg.toUpperCase()] })).toBe('write_inside_core_package');
    expect(tools.shell_exec.handler).not.toHaveBeenCalled();
    expect(await refused({ command: 'ls', cwd: parent, args: ['-la'] })).toBeUndefined();
    fs.unlinkSync(link);
    fs.rmSync(pkg, { recursive: true, force: true });
  });

  it('a core handler that throws (strict event contract) still records its core seqs', async () => {
    installFakeCore();
    registry.register(legacyTool('track_reorder', { emits: ['track:audio-clip-changed'] })); // the core reorder emits none
    await expect(registry.execute('track_reorder', { tracks: [IDS.lead2, 'Bass'] })).rejects.toThrow(/Event-contract violation/);
    const [row] = IntentLog.getInstance().query({});
    expect(row).toEqual(expect.objectContaining({ tool: 'track_reorder', status: 'failed', coreSeqs: [4] }));
  });
});
