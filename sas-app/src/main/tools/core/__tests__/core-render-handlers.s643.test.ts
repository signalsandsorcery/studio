/**
 * S-643 (ADR 0006 amendment S-643 in sas-engine-core, RM7): the render-cache, mastering and measurement tools on a
 * project of the engine core, over a fake core (fixtures/core-render-fake.ts), through the registry (the legacy
 * handlers throw if they ever run). The music database is never touched.
 *
 *   - routing: the eight tools are core-routed; the reads and the document-free ones are classed;
 *   - the mastering config: default, staged (ONE undoable meta.patch), mastered (render_ensure renders, masters beside
 *     the core's WAV and records it with render.setMastering), and the derived numbers (Q2) incl. the declared -1;
 *   - a superseded render (RENDER_RECORD_CONFLICT) fails the job "render superseded" and leaves no part behind;
 *   - render_get_status / render_mark_stale / render_cleanup_stale in today's envelopes;
 *   - sas_measure from the document and the D27 cache; sas_verify_outcome {goalId} refused (S-652, Q5);
 *   - F1: the UI's render-config read (IPC) forks to the core.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('electron-store', () =>
  jest.fn().mockImplementation(() => ({ get: (): undefined => undefined, set: (): undefined => undefined, has: (): boolean => false, delete: (): undefined => undefined }))
);
const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown): void => void ipcHandlers.set(channel, fn) },
  app: { getPath: (): string => '/tmp', isPackaged: false, getVersion: (): string => '0.0.0-test', getName: (): string => 'test' },
  BrowserWindow: { getAllWindows: (): unknown[] => [] },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { JobManager } from '../../../services/job-manager';
import { CORE_ROUTED_DOC_FREE, CORE_ROUTED_READS, CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../services/core-plugin-hosting';
import { _setCoreRenderCacheClientForTests, makeCoreRenderCacheClient } from '../../../services/core-render-records';
import { _setCoreMasteringDepsForTests } from '../../../services/core-render-mastering';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { FakeRenderCore } from '../../../services/__tests__/fixtures/core-render-fake';
import { _setCoreMeasureDepsForTests } from '../core-render-handlers';
import { CoreGoalFold, _setCoreGoalFoldFactoryForTests, type CoreGoalsClient, type LedgerLine } from '../../../services/goals/core-goal-ledger';
import { getCurrentCoreProject, setCurrentCoreProject } from '../../../services/core-project-state';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';

type Json = Record<string, unknown>;

const S643_TOOLS = [
  'render_get_status',
  'render_mark_stale',
  'render_cleanup_stale',
  'scene_get_render_config',
  'scene_set_render_config',
  'render_ensure',
  'sas_measure',
  'sas_verify_outcome',
];

const LOUDER = { version: 1, master_gain_db: 2, limiter: { enabled: true, ceiling_dbfs: -0.3, soft_knee: 0.9 } };

let fake: FakeRenderCore;
let dir: string;
let cache: string;
let locks: string[] = [];
let mastered: Array<{ input: string; output: string; gainDb: number }> = [];
const registry = ToolRegistry.getInstance();

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });

async function job(r: OperationResult): Promise<OperationResult> {
  const jobId = (r.changes as { jobId?: string } | undefined)?.jobId;
  if (!jobId) throw new Error(`no job: ${JSON.stringify(r)}`);
  for (let i = 0; i < 400; i++) {
    const j = JobManager.getInstance().getJob(jobId);
    if (j?.status === 'completed') return j.result as OperationResult;
    if (j?.status === 'failed') return { success: false, action: 'job', message: String(j.error), error: String(j.error) };
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error('the job did not finish');
}

function metaPatches(): Json[] {
  return fake.calls.filter((c) => c.method === 'intent.submit' && (c.params as Json).command === 'meta.patch').map((c) => (c.params as Json).params as Json);
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's643-'));
  cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  fake = new FakeRenderCore(cache);
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
  _resetCoreHostingForTests();
  _setCoreRenderCacheClientForTests(makeCoreRenderCacheClient(async () => fake));
  locks = [];
  mastered = [];
  _setCoreMasteringDepsForTests({
    engine: async () => fake,
    sampleRate: async () => 48_000,
    withRenderLock: async (kind, fn) => {
      locks.push(kind);
      return fn();
    },
    master: async (input, output, opts) => {
      mastered.push({ input, output, gainDb: opts.gainDb });
      fs.writeFileSync(output, Buffer.from(`RIFF mastered ${opts.gainDb}`));
      return {};
    },
  });
  registerTools();
});

afterEach(() => {
  _setCoreGoalFoldFactoryForTests(null);
  _setCoreMeasureDepsForTests(null);
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  _setCoreRenderCacheClientForTests(null);
  _setCoreMasteringDepsForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('S-643: routing', () => {
  it('routes the eight tools to the core, the reads and the document-free ones classed', () => {
    for (const t of S643_TOOLS) {
      expect(CORE_ROUTED_TOOLS).toContain(t);
      expect(classifyToolForCore(t)).toEqual({ core: 'native', route: 'core' });
    }
    expect([...CORE_ROUTED_READS].filter((t) => S643_TOOLS.includes(t)).sort()).toEqual(['render_get_status', 'scene_get_render_config']);
    expect([...CORE_ROUTED_DOC_FREE].filter((t) => S643_TOOLS.includes(t)).sort()).toEqual(
      ['render_cleanup_stale', 'render_ensure', 'render_mark_stale', 'sas_measure', 'sas_verify_outcome'].sort()
    );
  });
});

describe('S-643: the mastering config', () => {
  it('reads the default, stages ONE meta.patch, masters on render_ensure, and derives the numbers', async () => {
    const d = await run('scene_get_render_config', { sceneId: IDS.verse });
    expect(d.success).toBe(true);
    expect(d.changes).toMatchObject({ sceneId: IDS.verse, isDefault: true, configVersion: 0, appliedVersion: 0, appliedConfig: null, pending: false });

    const s = await run('scene_set_render_config', { sceneId: IDS.verse, config: LOUDER });
    expect(s.success).toBe(true);
    expect(s.changes).toMatchObject({ sceneId: IDS.verse, config: LOUDER, configVersion: 1 });
    expect(metaPatches()).toEqual([{ target: { kind: 'scene', id: IDS.verse }, set: { 'app.renderConfig': LOUDER }, remove: [] }]);
    expect((s.events ?? []).map((e) => e.type)).toContain('render:cache-stale');

    const again = await run('scene_set_render_config', { sceneId: IDS.verse, config: LOUDER });
    expect(again.changes).toMatchObject({ unchanged: true });
    expect(metaPatches()).toHaveLength(1);

    const staged = await run('scene_get_render_config', { sceneId: IDS.verse });
    expect(staged.changes).toMatchObject({ isDefault: false, configVersion: 1, appliedVersion: 0, pending: true, config: LOUDER });

    const done = await job(await run('render_ensure', { sceneId: IDS.verse }));
    expect(done.success).toBe(true);
    expect(locks).toEqual(['scene-mastering']);
    const render = fake.renders[0];
    expect(render.sceneId).toBe(IDS.verse);
    expect(render.options).toMatchObject({ loopBars: 4, sampleRate: 48_000, restorePluginState: true, endAllowanceSeconds: 1, timeSigNumerator: 4, timeSigDenominator: 4 });
    const out = String((done.changes as Json).filePath);
    expect(mastered).toEqual([{ input: out, output: `${out}.mastering-${process.pid}.tmp`, gainDb: 2 }]);
    const set = fake.cacheCalls.find((c) => c.method === 'render.setMastering');
    expect(set?.params).toMatchObject({ name: path.basename(out), part: `${path.basename(out)}.mastering-${process.pid}.tmp`, mastering: LOUDER });
    expect(fs.readFileSync(out, 'utf8')).toBe('RIFF mastered 2');
    expect(done.changes).toMatchObject({ sceneId: IDS.verse, renderId: path.basename(out), appliedVersion: 1, bars: 4 });

    const applied = await run('scene_get_render_config', { sceneId: IDS.verse });
    expect(applied.changes).toMatchObject({ configVersion: 1, appliedVersion: 1, pending: false, appliedConfig: LOUDER });

  });

  it('a superseded render fails the job and leaves no part behind', async () => {
    await run('scene_set_render_config', { sceneId: IDS.verse, config: LOUDER });
    const orig = fake.coreRenderCacheCall.bind(fake);
    fake.coreRenderCacheCall = async (method, params) => (method === 'render.setMastering' ? orig(method, { ...params, token: 'stale' }) : orig(method, params));
    const done = await job(await run('render_ensure', { sceneId: IDS.verse }));
    expect(done.success).toBe(false);
    expect(String(done.error)).toContain('render superseded');
    expect(fs.readdirSync(cache).filter((f) => f.includes('.mastering-'))).toEqual([]);
  });

  it('refuses an invalid config before anything is sent', async () => {
    const r = await run('scene_set_render_config', { sceneId: IDS.verse, config: { version: 1, master_gain_db: 99, limiter: LOUDER.limiter } });
    expect(r.success).toBe(false);
    expect(metaPatches()).toEqual([]);
  });

  it('stores a gain under 1e-6 dB as 0 (D23 refuses such a number)', async () => {
    await run('scene_set_render_config', { sceneId: IDS.verse, config: { ...LOUDER, master_gain_db: 1e-7 } });
    expect(metaPatches()[0]).toMatchObject({ set: { 'app.renderConfig': { master_gain_db: 0 } } });
  });
});

describe('S-643: the render cache tools', () => {
  it('status, mark stale and cleanup answer in today\'s envelopes', async () => {
    await job(await run('render_ensure', { sceneId: IDS.verse }));
    const one = await run('render_get_status', { sourceId: IDS.verse, sourceType: 'scene' });
    expect(one.changes).toMatchObject({ render: { id: `${IDS.verse}_4.wav`, isStale: false, bpm: 120, bars: 4 } });
    const none = await run('render_get_status', { sourceId: IDS.chorus, sourceType: 'scene' });
    expect(none.changes).toEqual({ render: null });
    expect(none.message).toBe(`No cached render for scene ${IDS.chorus}`);
    const stats = await run('render_get_status', {});
    expect(stats.changes).toMatchObject({ stats: { totalCount: 1, staleCount: 0 } });

    const bad = await run('render_mark_stale', { sourceId: IDS.verse });
    expect(bad).toMatchObject({ success: false, error: 'invalid_params' });
    const marked = await run('render_mark_stale', { sourceId: IDS.verse, sourceType: 'scene' });
    expect(marked.changes).toEqual({ markedCount: 1, deleted: false });
    expect((marked.events ?? []).map((e) => e.type)).toEqual(['render:cache-stale']);

    const cleaned = await run('render_cleanup_stale', {});
    expect(cleaned.changes).toEqual({ deletedCount: 1 });
    expect((cleaned.events ?? []).map((e) => e.type)).toEqual(['render:cache-pruned']);
    expect(fs.readdirSync(cache)).toEqual([]);
  });
});

describe('S-643: measurements', () => {
  it('measures structure and harmony from the document and keeps the envelopes as D27 cache values', async () => {
    const r = await run('sas_measure', { sceneId: IDS.verse, ids: ['structural-1', 'midi-1'] });
    expect(r.success).toBe(true);
    const ms = (r.changes as { measurements: Array<{ id: string; status: string; values: Json | null }> }).measurements;
    const structural = ms.find((m) => m.id === 'structural-1');
    expect(structural?.status).toBe('ok');
    expect(structural?.values).toMatchObject({ sceneId: IDS.verse, bars: 4, timeSignature: '4/4' });
    const put = fake.cacheCalls.filter((c) => c.method === 'entity.putData');
    expect(put.map((c) => c.params.key)).toContain('app/measurement:structural-1');
    expect(put.every((c) => c.params.persist === 'cache')).toBe(true);
    const stored = fake.entityCache.get(`scene:${IDS.verse}:app/measurement:structural-1`) as { schema: string; envelopes: unknown[] };
    expect(stored.schema).toBe('sas-measurements/1');
    expect(stored.envelopes).toHaveLength(1);
  });

  it('render: false reads only cached acoustic measurements of the scene as it is now', async () => {
    const r = await run('sas_measure', { sceneId: IDS.verse, ids: ['lufs-1'], render: false });
    const ms = (r.changes as { measurements: Array<{ id: string; status: string; reason?: string }> }).measurements;
    expect(ms).toEqual([expect.objectContaining({ id: 'lufs-1', status: 'unsupported' })]);
    expect(fake.renders).toEqual([]);
    expect(fake.cacheCalls.map((c) => c.method)).toContain('scene.renderBasis');
  });

  it('sas_verify_outcome {goalId} reads the goal from the core ledger (S-652 lifted the interim refusal)', async () => {
    const r = await run('sas_verify_outcome', { goalId: 'g-1' });
    expect(r.success).toBe(false);
    expect(r.message).not.toMatch(/not served on projects of the new engine/);
    expect(r.message).toMatch(/^goal g-1: /);
  });

  it('sas_verify_outcome verifies an inline structural outcome', async () => {
    const outcome = { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] };
    const r = await run('sas_verify_outcome', { sceneId: IDS.verse, outcome });
    expect(r.success).toBe(true);
    expect((r.changes as Json).verdict).toBe('achieved');
  });
});

describe('S-643 F1: the render-config IPC channel on a core project', () => {
  it('the read forks to the core and never reaches the music database (J17: the dead setter channels are gone)', async () => {
    const { registerSceneHandlers } = await import('../../../ipc-handlers/scene');
    registerSceneHandlers();
    const get = ipcHandlers.get('scene:getRenderConfig');
    expect(get).toBeTruthy();
    // J17 (S-871): scene:setRenderConfig / scene:reRenderWithConfig had no renderer caller (the retired Deck B card);
    // scene_set_render_config / render_ensure are the doors
    expect(ipcHandlers.has('scene:setRenderConfig')).toBe(false);
    expect(ipcHandlers.has('scene:reRenderWithConfig')).toBe(false);
    const before = (await get?.({}, 'core-project', IDS.verse)) as { success: boolean; snapshot: Json };
    expect(before).toMatchObject({ success: true, snapshot: { isDefault: true, configVersion: 0 } });
    expect((await run('scene_set_render_config', { sceneId: IDS.verse, config: LOUDER })).success).toBe(true);
    expect(metaPatches()).toHaveLength(1);
    const after = (await get?.({}, 'core-project', IDS.verse)) as { success: boolean; snapshot: Json };
    expect(after).toMatchObject({ success: true, snapshot: { configVersion: 1 } });
  });
});

describe('S-652 goal verifier retains its original session', () => {
  it.each([false, true])('records exactly one verdict on the original session; refuses after reopen=%s', async (reopen) => {
    const lines: LedgerLine[] = []; const batches: Array<Array<Record<string, unknown>>> = [];
    const client: CoreGoalsClient = {
      info: async () => ({ ok: true, value: { firstSeq: lines.length ? 1 : 0, lastSeq: lines.length, bytes: 0 } }),
      get: async (from) => ({ ok: true, value: { entries: lines.filter((l) => l.seq >= from), nextSeq: lines.length + 1, lastSeq: lines.length } }),
      append: async (entries, seq, actor) => {
        if (seq !== lines.length) return { ok: false, errorCode: 'GOALS_CONFLICT', error: 'conflict' };
        const firstSeq = lines.length + 1; batches.push(entries);
        entries.forEach((entry) => lines.push({ seq: lines.length + 1, at: 0, actor, entry }));
        return { ok: true, value: { firstSeq, lastSeq: lines.length } };
      },
      compact: async () => ({ ok: false, errorCode: 'INVALID_PARAMS', error: 'unused' }),
    };
    _setCoreGoalFoldFactoryForTests((projectId, guard) => new CoreGoalFold({ projectId, guard, client }));
    const created = await run('goal_create', { brief: 'verify bars' }); expect(created.success).toBe(true);
    const goal = String(created.changes!.goalId);
    const outcome = { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] };
    expect((await run('goal_update', { goal, outcome })).success).toBe(true);
    const count = batches.length;
    let switched = false;
    _setCoreMeasureDepsForTests({ build: async (doc, thresholds) => {
      await Promise.resolve();
      if (reopen) {
        switched = true;
        const state = getCurrentCoreProject()!;
        setCurrentCoreProject({ ...state, openedAt: state.openedAt + 1, openEpoch: 'reopened' });
      }
      return { doc, thresholds, engine: async () => { throw new Error('synthetic structural verifier must not render'); },
        sampleRate: async () => 48000, clips: async () => [], cache: makeCoreRenderCacheClient(async () => fake) };
    } });
    const result = await run('sas_verify_outcome', { sceneId: IDS.verse, goalId: goal, render: false });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ goalRecord: { recorded: !reopen } });
    expect(batches.length - count).toBe(reopen ? 0 : 1);
    if (reopen) expect(switched).toBe(true);
    else expect(batches[count].map((e) => e.kind)).toEqual(['verdict.recorded', 'goal.achieved']);
  });
});
