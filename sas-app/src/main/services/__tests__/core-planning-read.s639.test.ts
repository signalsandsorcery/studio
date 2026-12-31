/** @jest-environment node */
const mockIpcHandlers = new Map<string, (...args: unknown[]) => unknown>();
jest.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => mockIpcHandlers.set(name, fn), on: jest.fn() }, BrowserWindow: { getAllWindows: () => [] }, app: { getVersion: () => 'test', getName: () => 'test', getPath: () => '/private/tmp/sas-codex-s639-read-only/home', isPackaged: false } }));
import { beforeEach, afterEach, describe, it, expect, jest } from '@jest/globals';
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: () => { throw new Error('legacy engine forbidden'); }, onSharedEngineEvent: () => () => undefined }));
jest.mock('../../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: () => null, listScenesInCurrentProject: () => [] } }));
jest.mock('../checkpoint-service', () => ({ listCheckpoints: () => { throw new Error('checkpoint forbidden'); } }));
jest.mock('../agent-trace-recorder', () => ({ startTrace: () => { throw new Error('trace forbidden'); } }));
jest.mock('../plan-executor', () => ({ executePlan: () => { throw new Error('executor forbidden'); } }));
jest.mock('../intent-undo', () => ({ beginIntentUndo: () => undefined, finishIntentUndo: () => undefined, declaredFieldKeys: () => [] }));
import { ToolRegistry, type ToolExecutionPolicy } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { sas_create_plan, sas_validate_plan } from '../../tools/plan-tools';
import { summarize_project } from '../../workflows/creative/summarize-project';
import { FakeCore, installFakeCore, uninstallFakeCore, coreState } from './fixtures/core-s4-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';
import { setCurrentCoreProject, getCurrentCoreProject } from '../core-project-state';
import { activeCoreDocument, peekCoreDocumentStore } from '../core-document-runtime';
import { CORE_TOOL_HANDLERS } from '../../tools/core/core-tool-handlers';
import { runInCoreOperationGuard } from '../core-operation-guard';
import { buildSceneCreatePlan, buildRenderPreviewPlan } from '../plan-builder';
import type { Plan } from '../../../shared/types/agent-plan';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { CORE_PLANNING_READ_HANDLERS } from '../../tools/core/core-planning-read-handlers';
let registry: ToolRegistry; let fake: FakeCore; let begin: jest.SpiedFunction<IntentLog['begin']>;
const plan = (): Plan => buildSceneCreatePlan({ intent: 'scene', sceneName: 'New' }, { createdBy: 'cli' });
const validation = (r: OperationResult) => r.changes!.validation as { valid: boolean; errors: Array<{ code: string; path: string }> };
beforeEach(() => {
  registry = ToolRegistry.getInstance(); registry.clear(); registry.registerAll([sas_create_plan, sas_validate_plan, summarize_project]);
  for (const name of ['scene_create', 'dsl_track_create', 'dsl_generate_midi']) registry.register({ name, description: name, inputSchema: { type: 'object', properties: {} }, handler: async () => { throw new Error('planned tool executed'); } });
  fake = installFakeCore(new FakeCore());
  begin = jest.spyOn(IntentLog.getInstance(), 'begin').mockReturnValue(undefined as never);
  jest.spyOn(IntentLog.getInstance(), 'end').mockImplementation(() => undefined);
});
afterEach(() => { uninstallFakeCore(); registry.clear(); jest.restoreAllMocks(); });
describe('public core read-only planning tools', () => {
  it.each([
    { type: 'scene_create' }, { type: 'track_revise', trackId: IDS.bass, direction: 'sparser' },
    { type: 'transition_create', fromSceneId: IDS.verse, toSceneId: IDS.chorus }, { type: 'render_preview' },
  ])('builds a pure %s artifact with no job, intent, step execution or rollback downgrade', async params => {
    const r = await registry.execute('sas_create_plan', params);
    expect(r.success).toBe(true); expect(r.changes?.jobId).toBeUndefined();
    expect((r.changes!.plan as Plan).type).toBe(params.type); expect((r.changes!.plan as Plan).metadata.plan_schema_version).toBe(1);
    expect(begin).not.toHaveBeenCalled(); expect(fake.calls).toHaveLength(0);
  });
  it.each([{ type: 'render_preview' }, { intent: 'play it' }])('a plan to hear something names the tool that renders it, and the chosen scene: %s', async params => {
    const p = (await registry.execute('sas_create_plan', params)).changes!.plan as Plan;
    expect(p.steps).toMatchObject([{ type: 'sas_render_preview', inputs: { sceneId: IDS.verse } }]);
  });
  it.each([
    [{ type: 'scene_revise', sceneId: IDS.verse, direction: 'darker' }, 'revise_scene'],
    [{ type: 'mix_balance' }, 'dsl_track_volume'],
  ])('makes no plan for %s, which nothing could apply, and names the tool to use', async (params, tool) => {
    const r = await registry.execute('sas_create_plan', params);
    expect(r).toMatchObject({ success: false, error: 'plan_type_unavailable' });
    expect(r.changes?.plan).toBeUndefined(); expect(r.message).toContain(tool);
  });
  it.each([{ type: 'composite' }, { type: 'track_revise' }, { roles: [3], intent: 'beat' }, { intent: 'revise bass' }, { intent: 'summary' }, { intent: 'balance the mix' }, { intent: 'a transition please' }, { type: [] }])('refuses malformed or misleading builder routing %s', async params => {
    expect((await registry.execute('sas_create_plan', params)).success).toBe(false); expect(begin).not.toHaveBeenCalled();
  });
  it('works document-free/read-only, preserving the original explicit-key artifact and caller policy', async () => {
    setCurrentCoreProject(coreState({ readOnly: true }));
    peekCoreDocumentStore()!.clear();
    let policy: ToolExecutionPolicy | undefined;
    const p = { type: 'scene_create', 'idempotency-key': 'same' };
    const [a, b] = await Promise.all([registry.execute('sas_create_plan', p, { onPolicy: v => { policy = v; } }), registry.execute('sas_create_plan', p)]);
    expect(a.success).toBe(true); expect(a.changes?.plan).toEqual(b.changes?.plan); expect(policy).toMatchObject({ readOnly: true, reloadsUi: false });
    expect(registry.isReadOnly('sas_create_plan')).toBe(false); expect(begin).not.toHaveBeenCalled();
    expect((await registry.execute('summarize_project', {})).error).toBe('core_document_unavailable');
  });
  it('reports real display names/tempo and unavailable checkpoint history, with coherent cached observation', async () => {
    const a = await registry.execute('summarize_project', { verbosity: 'detailed', idempotencyKey: 's' });
    expect(a.message).toContain("Active scene: 'Verse'"); expect(a.message).toContain("'Bass'");
    expect(a.changes?.checkpointHistory).toEqual({ available: false, reason: 'unsupported' }); expect(a.changes?.counts).not.toHaveProperty('checkpoints');
    const doc = activeCoreDocument()!.doc; doc.seq += 1; doc.project.name = 'Later';
    const b = await registry.execute('summarize_project', { verbosity: 'detailed', idempotencyKey: 's' });
    expect(b).toEqual(a);
    const c = await registry.execute('summarize_project', {}); expect(c.message).toContain('Later'); expect(c.changes?.observed).toMatchObject({ seq: doc.seq }); expect(begin).not.toHaveBeenCalled();
  });
  it('validates capabilities separately without running or changing an otherwise structural plan', async () => {
    const p = plan(); const before = JSON.stringify(p); const r = await registry.execute('sas_validate_plan', { plan: p });
    expect(r.success).toBe(true); expect(validation(r).valid).toBe(false);
    // J4: the core executor exists; checkpoint_undo maps to the plan's one undo step (a warning, never an error)
    expect(validation(r).errors.map(e => e.code)).not.toEqual(expect.arrayContaining(['plan_executor_unavailable']));
    expect(validation(r).errors.map(e => e.code)).not.toContain('checkpoint_unavailable');
    expect((r.changes!.validation as { warnings: Array<{ code: string }> }).warnings.map(w => w.code)).toContain('checkpoint_as_undo_step');
    expect(JSON.stringify(p)).toBe(before); expect(begin).not.toHaveBeenCalled(); expect(fake.calls).toHaveLength(0);
  });
  it.each([null, [], {}, { ...plan(), steps: [null] }, { ...plan(), preconditions: null }, { ...plan(), rollback: { strategy: 'invented' } }, { ...plan(), steps: [{ id: 'x', type: 'scene_delete', inputs: { sceneId: 2 } }] }])('returns structured diagnostics for malformed JSON %s', async p => {
    const r = await registry.execute('sas_validate_plan', { plan: p }); expect(r.success).toBe(true); expect(validation(r).valid).toBe(false); expect(validation(r).errors.length).toBeGreaterThan(0);
  });
  it('checks duplicate/forward/missing-output refs, ambiguous names and track scene membership', async () => {
    const p = plan(); p.preconditions = { scene_id: IDS.chorus, track_ids: [IDS.bass] };
    p.steps = [{ id: 'first', type: 'scene_create', inputs: { name: '${steps.later.outputs.sceneId}' } }, { id: 'later', type: 'scene_create', inputs: {} }, { id: 'later', type: 'scene_create', inputs: {} }];
    const r = validation(await registry.execute('sas_validate_plan', { plan: p })); expect(r.errors.map(e => e.code)).toEqual(expect.arrayContaining(['track_scene_mismatch', 'forward_reference', 'duplicate_step_id']));
    const scenes = activeCoreDocument()!.doc.project.decks[0].scenes; scenes[1].name = scenes[0].name;
    p.preconditions = { scene_id: scenes[0].name }; expect(validation(await registry.execute('sas_validate_plan', { plan: p })).errors.map(e => e.code)).toContain('ambiguous_selector');
  });
  it('refuses synthetics, unknown/backend/UI tools and missing registered core handlers', async () => {
    const p = buildRenderPreviewPlan({ intent: 'preview' }, { createdBy: 'cli' }); p.steps[0].type = 'audio_preview';
    const r = await registry.execute('sas_validate_plan', { plan: p }); expect(validation(r).errors.map(e => e.code)).toContain('synthetic_executor_unavailable');
    p.steps = [{ id: 'x', type: 'scene_create', inputs: {} }];
    const missing = await CORE_PLANNING_READ_HANDLERS.sas_validate_plan({ plan: p }, { has: () => true, getOutputProperties: () => undefined, handlerNames: new Set() });
    expect(validation(missing).errors.map(e => e.code)).toContain('core_handler_missing');
  });
  it.each(['switch', 'reopen'])('captures admission before dynamic handler import: %s', async kind => {
    const call = registry.execute('sas_create_plan', { type: 'scene_create' });
    const old = getCurrentCoreProject()!; setCurrentCoreProject({ ...old, ...(kind === 'switch' ? { id: 'core:/synthetic/new.sas' } : { openedAt: old.openedAt + 1 }) });
    expect((await call).error).toBe('CORE_READ_CANCELLED'); expect(begin).not.toHaveBeenCalled(); expect(fake.calls).toHaveLength(0);
  });
  it('partitions legacy cache and same-package reopen, without borrowing a caller policy', async () => {
    uninstallFakeCore(); const p = { type: 'scene_create', idempotencyKey: 'same' };
    const legacy = await registry.execute('sas_create_plan', p); expect(begin).toHaveBeenCalledTimes(1); begin.mockClear();
    fake = installFakeCore(new FakeCore()); const a = await registry.execute('sas_create_plan', p);
    expect(a.changes?.plan).not.toEqual(legacy.changes?.plan);
    setCurrentCoreProject({ ...getCurrentCoreProject()!, openedAt: getCurrentCoreProject()!.openedAt + 1 }); const b = await registry.execute('sas_create_plan', p);
    expect(b.changes?.plan).not.toEqual(a.changes?.plan); expect(begin).not.toHaveBeenCalled();
  });
  it('checks a cancelled joining caller separately while the original cache miss succeeds', async () => {
    const original = CORE_TOOL_HANDLERS.sas_create_plan;
    let release!: () => void; const hold = new Promise<void>(r => { release = r; });
    const spy = jest.spyOn(CORE_TOOL_HANDLERS, 'sas_create_plan').mockImplementation(async p => { await hold; return original(p); });
    const params = { type: 'scene_create', idempotencyKey: 'join' };
    const first = registry.execute('sas_create_plan', params);
    let cancelled = false;
    const join = runInCoreOperationGuard(() => { if (cancelled) throw new Error('caller cancelled'); }, () => registry.execute('sas_create_plan', params));
    await Promise.resolve(); await Promise.resolve(); cancelled = true; release();
    expect((await first).success).toBe(true); expect((await join).error).toBe('CORE_READ_CANCELLED'); expect(spy).toHaveBeenCalledTimes(1);
  });
});

import { registerToolsMcpHandlers } from '../../ipc-handlers/tools-mcp';
import { ipcDuplicatePrevention } from '../../ipc-duplicate-prevention';
import { setMutationBroadcaster, _resetMutationBroadcasterForTests } from '../mutation-broadcaster';
import { HostServiceMethods } from '../plugin-host-mixins/host-services';
import type { PluginHostImplCore } from '../plugin-host-impl';
import http from 'http';
import type express from 'express';
import type { AddressInfo } from 'net';
const invokeIpc = async (channel: string, params: Record<string, unknown> = {}): Promise<{ result: OperationResult }> => mockIpcHandlers.get(channel)!(null, 'summarize_project', params) as Promise<{ result: OperationResult }>;
it.each(['tools:execute', 'mcp:execute'])('actual %s IPC bypasses generic cache, remains fresh and refuses pre-import reopen', async channel => {
  registerToolsMcpHandlers(); const broadcast = jest.fn(); setMutationBroadcaster(broadcast);
  const dedupe = jest.spyOn(ipcDuplicatePrevention, 'getDuplicatePromise');
  const a = await invokeIpc(channel);
  activeCoreDocument()!.doc.project.name = 'Fresh'; activeCoreDocument()!.doc.seq += 1;
  const b = await invokeIpc(channel);
  expect(b.result.message).toContain('Fresh'); expect(b.result.changes?.observed).not.toEqual(a.result.changes?.observed);
  const old = invokeIpc(channel); setCurrentCoreProject({ ...getCurrentCoreProject()!, openedAt: getCurrentCoreProject()!.openedAt + 1 });
  expect((await old).result.error).toBe('CORE_READ_CANCELLED');
  expect(dedupe).not.toHaveBeenCalled(); expect(broadcast).not.toHaveBeenCalled(); _resetMutationBroadcasterForTests();
});
it('same-key calls across reopen never join the old in-flight read, including the IPC path', async () => {
  registerToolsMcpHandlers();
  const original = CORE_TOOL_HANDLERS.summarize_project;
  let release!: () => void; const hold = new Promise<void>(r => { release = r; });
  let began!: () => void; const started = new Promise<void>(r => { began = r; });
  jest.spyOn(CORE_TOOL_HANDLERS, 'summarize_project').mockImplementationOnce(async p => { began(); await hold; return original(p); });
  const first = invokeIpc('tools:execute', { idempotencyKey: 'cross-reopen' }); await started;
  setCurrentCoreProject({ ...getCurrentCoreProject()!, openedAt: getCurrentCoreProject()!.openedAt + 1 });
  const second = await invokeIpc('tools:execute', { idempotencyKey: 'cross-reopen' }); expect(second.result.success).toBe(true);
  release(); expect((await first).result.error).toBe('CORE_READ_CANCELLED');
});
it('core taxonomy refusals never log an intent despite legacy definition flags', async () => {
  registry.register({ ...sas_create_plan, inputSchema: { type: 'object', properties: { role: { type: 'string', enum: ['bass'] } } } });
  await registry.execute('sas_create_plan', { role: 'nonsense' }); expect(begin).not.toHaveBeenCalled();
});
it('actual plugin caller retains policy and refuses a switch after registry return without reload', async () => {
  const Base = class { pluginId = '@signalsandsorcery/chat-panel'; } as unknown as new () => PluginHostImplCore;
  const host = new (HostServiceMethods(Base))(); const broadcast = jest.fn(); setMutationBroadcaster(broadcast);
  const execute = registry.execute.bind(registry);
  jest.spyOn(registry, 'execute').mockImplementation(async (...args) => { const r = await execute(...args); setCurrentCoreProject(null); return r; });
  const result = await host.executeAppTool('summarize_project', {});
  expect(result.success).toBe(false); expect(result.error).toBe('CORE_READ_CANCELLED'); expect(broadcast).not.toHaveBeenCalled(); _resetMutationBroadcasterForTests();
});
it('actual plugin pre-registry import cannot retarget a core read into legacy', async () => {
  const Base = class { pluginId = '@signalsandsorcery/chat-panel'; } as unknown as new () => PluginHostImplCore;
  const host = new (HostServiceMethods(Base))();
  const call = host.executeAppTool('summarize_project', {}); setCurrentCoreProject(null);
  expect((await call).error).toBe('CORE_READ_CANCELLED'); expect(begin).not.toHaveBeenCalled();
});
it('actual HTTP route checks returned policy and emits neither mutation channel after a switch', async () => {
  const { SASApiServer } = await import('../../api-server');
  process.env.SAS_API_AUTH = 'compat'; // the token has its own tests
  const api = new SASApiServer(); const broadcast = jest.fn(); api.setMutationBroadcaster(broadcast);
  const sse = jest.spyOn(api as unknown as { broadcastSSE: (type: string, event: unknown) => void }, 'broadcastSSE');
  const app = (api as unknown as { app: express.Express }).app;
  const listener = app.listen(0, '127.0.0.1'); await new Promise<void>(resolve => listener.once('listening', resolve));
  const port = (listener.address() as AddressInfo).port;
  const execute = registry.execute.bind(registry);
  jest.spyOn(registry, 'execute').mockImplementation(async (...args) => { const r = await execute(...args); setCurrentCoreProject(null); return r; });
  try {
    const payload = JSON.stringify({ action: 'summarize_project', params: {} });
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/api/v1/execute', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, res => { let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve(text)); });
      req.on('error', reject); req.end(payload);
    });
    expect(JSON.parse(body).data).toMatchObject({ success: false, error: 'CORE_READ_CANCELLED' }); expect(broadcast).not.toHaveBeenCalled(); expect(sse.mock.calls.filter(c => c[0] === 'mutation')).toHaveLength(0);
  } finally { await new Promise<void>(resolve => listener.close(() => resolve())); api.stop(); delete process.env.SAS_API_AUTH; }
});
it('actual MCP dispatcher serializes guarded failure without mutation or legacy fallback', async () => {
  const { SasMcpServer } = await import('../../mcp-server'); const server = new SasMcpServer();
  const execute = registry.execute.bind(registry);
  jest.spyOn(registry, 'execute').mockImplementation(async (...args) => { const r = await execute(...args); setCurrentCoreProject(null); return r; });
  const result = await (server as unknown as { dispatch: (name: string, params: Record<string, unknown>) => Promise<{ isError: boolean; content: Array<{ text: string }> }> }).dispatch('sas_create_plan', { type: 'scene_create' });
  expect(result.isError).toBe(true); expect(JSON.parse(result.content[0].text).error).toBe('CORE_READ_CANCELLED'); expect(begin).not.toHaveBeenCalled();
});

it('zero-scene summaries and unfocused scenes never fabricate focus or checkpoint counts', async () => {
  const doc = activeCoreDocument()!.doc; doc.session.decks['loop-a']!.activeSceneId = null;
  expect((await registry.execute('summarize_project', {})).message).toContain('No scene is active');
  doc.project.decks.forEach(d => { d.scenes = []; });
  const r = await registry.execute('summarize_project', {}); expect(r.changes?.counts).toEqual({ scenes: 0, tracks: 0 }); expect(r.message).not.toContain('No checkpoints');
});
it('keyed validation retains its observed sequence; unkeyed validation reads freshly', async () => {
  const p = plan(); const args = { plan: p, idempotency_key: 'validation-observation' };
  const a = await registry.execute('sas_validate_plan', args); activeCoreDocument()!.doc.seq += 1;
  expect(await registry.execute('sas_validate_plan', args)).toEqual(a);
  expect((await registry.execute('sas_validate_plan', { plan: p })).changes?.observed).not.toEqual(a.changes?.observed);
});
it('cached hits still check the retry caller after the awaited result', async () => {
  const args = { type: 'scene_create', idempotencyKey: 'cancelled-hit' }; await registry.execute('sas_create_plan', args);
  let cancelled = false; const call = runInCoreOperationGuard(() => { if (cancelled) throw new Error('caller cancelled'); }, () => registry.execute('sas_create_plan', args));
  cancelled = true; expect((await call).error).toBe('CORE_READ_CANCELLED');
});
it('capability diagnostics distinguish unsupported backends, renderer tools and compensation', async () => {
  for (const type of ['db_query', 'ui_view_state', 'plugin:unknown:read']) registry.register({ name: type, description: type, inputSchema: { type: 'object', properties: {} }, handler: async () => { throw new Error('not executed'); } });
  const p = plan(); p.rollback.strategy = 'compensate_per_step'; p.steps = ['db_query', 'ui_view_state', 'plugin:unknown:read'].map((type, i) => ({ id: String(i), type, inputs: {} }));
  const codes = validation(await registry.execute('sas_validate_plan', { plan: p })).errors.map(e => e.code);
  expect(codes).toEqual(expect.arrayContaining(['core_step_unavailable', 'headless_step_unavailable', 'compensation_unavailable']));
  expect(codes).not.toContain('plan_executor_unavailable');
});
it('missing document preconditions, unsupported versions and declared output keys fail explicitly', async () => {
  registry.register({ name: 'scene_create', description: 'test', inputSchema: { type: 'object', properties: {} }, outputSchema: { type: 'object', properties: { sceneId: { type: 'string' } } }, handler: async () => { throw new Error('not executed'); } });
  const p = plan(); p.steps = [{ id: 'a', type: 'scene_create', inputs: {} }, { id: 'b', type: 'dsl_track_create', inputs: { sceneId: '${steps.a.outputs.wrong}' } }];
  expect(validation(await registry.execute('sas_validate_plan', { plan: p })).errors.map(e => e.code)).toContain('unknown_output_key');
  peekCoreDocumentStore()!.clear();
  expect(validation(await registry.execute('sas_validate_plan', { plan: p })).errors.map(e => e.code)).toContain('core_document_unavailable');
  const bad = { ...p, metadata: { ...p.metadata, plan_schema_version: 2 } };
  expect(validation(await registry.execute('sas_validate_plan', { plan: bad })).errors.map(e => e.code)).toContain('unsupported_schema_version');
});
