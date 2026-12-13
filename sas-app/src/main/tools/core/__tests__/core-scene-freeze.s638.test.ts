/**
 * @jest-environment node
 *
 * S-638 (D-499 headless): `scene_freeze` on a project of the engine core. The batch's members are the scene's tracks
 * in the DOCUMENT, each through the per-track freeze (track-freeze-service.ts forks to core-track-freeze.ts, faked
 * here at its three entry points); the decks stop once; a track already in the state, or one with no plugin chain, is
 * skipped; one failure does not stop the batch; a transition scene is refused. The music DB is never read.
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
const mockFrozen = new Set<string>();
const mockCalls: string[] = [];
const mockFail = new Set<string>();
/** S-821: what a track's stem render named (CoreFreezeResult.warnings). */
const mockWarnings = new Map<string, string[]>();
jest.mock('../../../services/core-track-freeze', () => {
  const actual = jest.requireActual('../../../services/core-track-freeze') as Record<string, unknown>;
  const state = (id: string): Record<string, unknown> => ({ frozen: mockFrozen.has(id), stale: false, staleReasons: [], missingDeps: [], deps: [], latentFreshFreeze: false, freezable: true });
  return {
    ...actual,
    coreTrackFreezeState: async (id: string) => state(id),
    coreFreezeTrack: async (id: string) => {
      mockCalls.push(`freeze:${id}`);
      if (mockFail.has(id)) throw new Error('Freeze render failed: the fake refused it');
      mockFrozen.add(id);
      const warnings = mockWarnings.get(id);
      return { state: state(id), rendered: true, ...(warnings ? { warnings } : {}) };
    },
    coreUnfreezeTrack: async (id: string) => {
      mockCalls.push(`unfreeze:${id}`);
      mockFrozen.delete(id);
      return state(id);
    },
  };
});
const mockStops: number[] = [];
jest.mock('../../../services/core-deck-play', () => {
  const actual = jest.requireActual('../../../services/core-deck-play') as Record<string, unknown>;
  return {
    ...actual,
    coreDeckStopAll: async () => {
      mockStops.push(1);
      return { success: true };
    },
  };
});

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { JobManager } from '../../../services/job-manager';
import { CORE_ROUTED_TOOLS } from '../../tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';

const registry = ToolRegistry.getInstance();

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

const run = (name: string, params: Record<string, unknown>): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  installFakeCore();
  mockFrozen.clear();
  mockCalls.length = 0;
  mockFail.clear();
  mockWarnings.clear();
  mockStops.length = 0;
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
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  jest.restoreAllMocks();
});

describe('scene_freeze on a core project', () => {
  it('freezes every track with a chain in document order, stops the decks once, skips the chainless one', async () => {
    const r = await job(await run('scene_freeze', { scene: 'Verse' }));
    expect(r.success).toBe(true);
    expect(mockStops).toHaveLength(1);
    expect(mockCalls).toEqual([`freeze:${IDS.bass}`, `freeze:${IDS.drums}`, `freeze:${IDS.lead}`]);
    expect(r.changes).toEqual({ scene: 'Verse', frozen: ['Bass', 'Drums', 'Synth Lead'], skipped: ['Synth Lead 2'], failed: [] });
    expect((r.events ?? []).map((e) => e.type)).toEqual(['track:frozen', 'track:frozen', 'track:frozen']);
  });

  it('skips the frozen ones, reports a failure without stopping, and unfreezes', async () => {
    mockFrozen.add(IDS.bass);
    mockFail.add(IDS.drums);
    const r = await job(await run('scene_freeze', { scene: 'Verse' }));
    expect(r.success).toBe(false);
    expect(r.changes).toEqual(expect.objectContaining({ frozen: ['Synth Lead'], skipped: ['Bass', 'Synth Lead 2'], failed: [expect.stringMatching(/^Drums: .*fake refused it/)] }));
    mockCalls.length = 0;
    const u = await job(await run('scene_freeze', { scene: 'Verse', unfreeze: true }));
    expect(mockCalls).toEqual([`unfreeze:${IDS.bass}`, `unfreeze:${IDS.lead}`]);
    expect(u.changes).toEqual(expect.objectContaining({ frozen: ['Bass', 'Synth Lead'], skipped: ['Drums', 'Synth Lead 2'], failed: [] }));
  });

  it('S-821: what a stem\'s render named rides the batch as warnings per track; the freeze still succeeds', async () => {
    mockWarnings.set(IDS.lead, ['BUILTIN_NOT_RENDERED: The built-in "Reverb" on "Synth Lead" isn\'t rendered by the new engine yet.']);
    const r = await job(await run('scene_freeze', { scene: 'Verse' }));
    expect(r.success).toBe(true);
    expect((r.changes as { warnings?: string[] }).warnings).toEqual(['Synth Lead: BUILTIN_NOT_RENDERED: The built-in "Reverb" on "Synth Lead" isn\'t rendered by the new engine yet.']);
  });

  it('S-844: successful stems retain their advisories when another track fails', async () => {
    mockWarnings.set(IDS.bass, ['PLUGIN_ADVISORY: Bass plays, but does not accept routed audio.']);
    mockFail.add(IDS.drums);
    const r = await job(await run('scene_freeze', { scene: 'Verse' }));
    expect(r.success).toBe(false);
    expect(r.changes).toMatchObject({ frozen: ['Bass', 'Synth Lead'], warnings: ['Bass: PLUGIN_ADVISORY: Bass plays, but does not accept routed audio.'] });
    expect(r.events?.map((e) => e.type)).toEqual(['track:frozen', 'track:frozen']);
  });

  it('refuses a transition scene up front', async () => {
    const r = await run('scene_freeze', { scene: IDS.transition });
    expect(r.success).toBe(false);
    expect(r.error).toBe('transition_unsupported');
    expect(mockCalls).toEqual([]);
  });
});
