/**
 * @jest-environment node
 *
 * S-592 (D-475): dsl_animate_list / _add / _update / _remove on a core project through the registry (the HTTP / MCP /
 * CLI door), each making the Animate panel's own host calls (core-animate.ts): a selector resolves to the document's
 * track id, the scene is the document's loop-a scene, and the music DB is never read (D-452).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
const mockGetDatabase = jest.fn((): never => {
  throw new Error('the music DB was read on a core project');
});
jest.mock('../../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async () => undefined),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set()),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
/** Every invoke's (pluginId, method, sceneId); dispatched to the core host handlers as the panel's calls are. */
const mockInvokes: Array<{ pluginId: string; method: string; sceneId: string | null | undefined }> = [];
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: string | null | undefined): Promise<unknown> => {
    mockInvokes.push({ pluginId, method, sceneId });
    const { dispatchCoreHostMethod } = jest.requireActual('../../../services/core-host-methods') as typeof import('../../../services/core-host-methods');
    const { PROJECT_REF_ID, IDS: ids } = jest.requireActual('../../../services/__tests__/fixtures/core-s3-transcripts') as typeof import('../../../services/__tests__/fixtures/core-s3-transcripts');
    const p = dispatchCoreHostMethod(
      { pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : ids.verse, projectRef: PROJECT_REF_ID, assertCapability: () => undefined },
      method,
      args
    );
    if (p !== null) return p;
    throw new Error(`as-is host method ${method} is not served in this test`);
  },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { CORE_ROUTED_READS, CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { CORE_ANIMATE_TOOL_HANDLERS } from '../core-animate-handlers';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../services/core-plugin-hosting';
import { registerCorePanelDataPort, type CorePanelDataPort } from '../../../services/core-panel-data-port';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { FakeAnimateCore } from '../../../services/__tests__/fixtures/core-animate-fake';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';

const ANIMATE = '@signalsandsorcery/animate';
let fake: FakeAnimateCore;
const registry = ToolRegistry.getInstance();
const data = new Map<string, unknown>();
const memoryPort: CorePanelDataPort = {
  get: async (c, s, k) => data.get(`${c.pluginId}|${s.kind === 'scene' ? s.sceneId : 'project'}|${k}`) ?? null,
  getAll: async () => ({}),
  set: async (c, s, k, v) => {
    data.set(`${c.pluginId}|${s.kind === 'scene' ? s.sceneId : 'project'}|${k}`, v);
  },
  delete: async () => undefined,
};

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      ...(CORE_ROUTED_READS.has(name) ? { readOnly: true } : {}),
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockGetDatabase.mockClear();
  IntentLog.resetForTests();
  registerTools();
  mockInvokes.length = 0;
  data.clear();
  fake = new FakeAnimateCore();
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
  registerCorePanelDataPort(memoryPort);
  _resetCoreHostingForTests();
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  registerCorePanelDataPort(null);
  registry.clear();
  jest.restoreAllMocks();
});

describe('dsl_animate_* on a core project', () => {
  it('every animate tool is core-routed with its core handler', () => {
    for (const name of Object.keys(CORE_ANIMATE_TOOL_HANDLERS)) {
      expect([name, classifyToolForCore(name)]).toEqual([name, { core: 'native', route: 'core' }]);
      expect(CORE_TOOL_HANDLERS[name]).toBe(CORE_ANIMATE_TOOL_HANDLERS[name]);
    }
  });

  it('add (a selector to the document track id), list, update, remove: the panel host calls, never the DB', async () => {
    const added = await run('dsl_animate_add', { type: 'autopan', targets: IDS.lead, rate: '1/4' });
    expect(added.success).toBe(true);
    const id = String((added.changes as Record<string, unknown>).id);
    expect(fake.animateOf('plugin.setMotion')).toEqual([expect.objectContaining({ trackId: IDS.lead, target: 'pan', rateQn: 1 })]);
    expect(mockInvokes.map((i) => [i.pluginId, i.method, i.sceneId])).toEqual([[ANIMATE, 'setAnimation', IDS.verse]]);

    const listed = await run('dsl_animate_list');
    expect(listed.success).toBe(true);
    expect((listed.changes as { animations: Array<Record<string, unknown>> }).animations).toEqual([
      expect.objectContaining({ id, type: 'autopan', enabled: true, targets: ['Synth Lead'] }),
    ]);

    const updated = await run('dsl_animate_update', { id, amount: 0.3 });
    expect(updated.success).toBe(true);
    expect(fake.animateOf('plugin.setMotion').at(-1)).toEqual(expect.objectContaining({ trackId: IDS.lead, amount: 0.3 }));

    const removed = await run('dsl_animate_remove', { id });
    expect(removed.success).toBe(true);
    expect(fake.animateOf('plugin.setMotion').at(-1)).toEqual(expect.objectContaining({ trackId: IDS.lead, amount: 0 }));
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });

  it('a duck on the bass listening to the drums, by selectors', async () => {
    fake.clips.set(IDS.clipDrums, [0, 4, 8, 12].map((qn) => ({ start: qn * 48_000, dur: 12_000, pitch: 36, vel: 100 })));
    const r = await run('dsl_animate_add', { type: 'duck', targets: 'Bass', sources: 'Drums' });
    expect(r.success).toBe(true);
    expect(fake.animateOf('plugin.setSidechain')).toEqual([expect.objectContaining({ trackId: IDS.bass, onsetsQn: [0, 4, 8, 12] })]);
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });

  it('dsl_sweep stays refused on core projects (D-436)', async () => {
    registry.register({
      name: 'dsl_sweep',
      description: 'dsl_sweep',
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error('the legacy dsl_sweep ran on a core project');
      },
    });
    const r = await run('dsl_sweep', { track: 'Synth Lead' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('unsupported_in_core_project');
  });
});
