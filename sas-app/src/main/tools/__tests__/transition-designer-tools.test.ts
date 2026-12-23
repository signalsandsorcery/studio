/**
 * Tests for the Transition Designer agent tools (Phase T).
 *
 * The orchestration service is mocked (its own suite covers the real DB/engine
 * work — transition-designer-service.test.ts); these tests pin the tool layer:
 * gates, transition-scene resolution rules, the validation matrix,
 * clarification payload shapes, the async-job envelope (real JobManager), and
 * transition_remove's table+meta cleanup contract.
 */

const mockProjectBindingService = {
  getCurrentProject: jest.fn<any>(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (...args: unknown[]) => mockProjectBindingService.getCurrentProject(...args),
  },
}));

const mockEngine = {
  getSceneList: jest.fn<any>(),
  getTrackList: jest.fn<any>(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
  onSharedEngineEvent: jest.fn(() => () => {}),
}));

const mockIsRendering = jest.fn<any>(() => false);
jest.mock('../../services/transition-render-lock', () => ({
  isTransitionRenderInProgress: () => mockIsRendering(),
}));

// SQL-dispatching light DB mock — transition_remove reads member rows by id.
const dbRows = new Map<string, Record<string, unknown>>();

const mockService = {
  readSceneRow: jest.fn<any>(),
  listTransitionScenes: jest.fn<any>(),
  readTransitionMetas: jest.fn<any>(),
  loadScenePool: jest.fn<any>(),
  countFamilyMembers: jest.fn<any>(),
  findMemberTable: jest.fn<any>(),
  removeTransitionMembers: jest.fn<any>(),
  runTransitionCrossfade: jest.fn<any>(),
  runTransitionFade: jest.fn<any>(),
};
jest.mock('../../services/transition-designer-service', () => ({
  MAX_TRACKS_PER_FAMILY: 16,
  FAMILY_PLUGIN_IDS: {
    synth: '@signalsandsorcery/synth-generator',
    drum: '@signalsandsorcery/drum-generator',
    instrument: '@signalsandsorcery/instrument-generator',
    loops: '@signalsandsorcery/loops',
  },
  TRANSITION_FAMILIES: ['synth', 'drum', 'instrument', 'loops'],
  readSceneRow: (...args: unknown[]) => mockService.readSceneRow(...args),
  listTransitionScenes: (...args: unknown[]) => mockService.listTransitionScenes(...args),
  readTransitionMetas: (...args: unknown[]) => mockService.readTransitionMetas(...args),
  loadScenePool: (...args: unknown[]) => mockService.loadScenePool(...args),
  countFamilyMembers: (...args: unknown[]) => mockService.countFamilyMembers(...args),
  findMemberTable: (...args: unknown[]) => mockService.findMemberTable(...args),
  removeTransitionMembers: (...args: unknown[]) => mockService.removeTransitionMembers(...args),
  runTransitionCrossfade: (...args: unknown[]) => mockService.runTransitionCrossfade(...args),
  runTransitionFade: (...args: unknown[]) => mockService.runTransitionFade(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  transition_add_crossfade,
  transition_add_fade,
  transition_remove,
  transitionDesignerTools,
} from '../transition-designer-tools';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../job-tools';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

const TR_SCENE = {
  dbSceneId: 'db-tr',
  name: 'Verse → Drop',
  sceneType: 'transition' as const,
  fromSceneId: 'db-from',
  toSceneId: 'db-to',
  bars: 4,
  timeSignature: '4/4',
};

function poolTrack(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    dbId: 'src-a',
    engineTrackId: 'eng-src-a',
    name: 'Verse Bass',
    role: 'bass',
    family: 'synth',
    pluginId: '@signalsandsorcery/synth-generator',
    used: false,
    ...overrides,
  };
}

function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

/** Drive an async-job tool to its terminal state via wait_for_job. */
async function driveJob(
  handler: (params: Record<string, unknown>) => Promise<any>,
  args: Record<string, unknown>,
): Promise<{
  queued: any;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await handler(args);
  const jobId = (queued.changes as Record<string, unknown> | undefined)?.jobId as string | undefined;
  if (!jobId) return { queued, workflowResult: null, jobError: undefined, jobStatus: undefined };
  let stillWaiting = true;
  let waited;
  const deadline = Date.now() + 5000;
  while (stillWaiting && Date.now() < deadline) {
    waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    stillWaiting = (waited.changes as Record<string, unknown> | undefined)?.stillWaiting === true;
  }
  if (!waited) throw new Error(`driveJob: jobId=${jobId} timed out`);
  const changes = waited.changes as Record<string, unknown>;
  return {
    queued,
    workflowResult: (changes.result as Record<string, unknown> | undefined) ?? null,
    jobError: changes.error as string | undefined,
    jobStatus: changes.status as string | undefined,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  resetJobMgr();
  dbRows.clear();
  mockIsRendering.mockReturnValue(false);

  mockProjectBindingService.getCurrentProject.mockReturnValue({
    id: 'project-1',
    name: 'Test',
    activeSceneId: 'db-tr',
  });
  mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
  mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });

  // Default world: the ACTIVE scene is the transition.
  mockService.readSceneRow.mockImplementation((_db: unknown, _pid: unknown, id: unknown) =>
    id === 'db-tr' ? TR_SCENE : null,
  );
  mockService.listTransitionScenes.mockReturnValue([TR_SCENE]);
  mockService.readTransitionMetas.mockReturnValue({ pairs: [], fades: [], usedSourceDbIds: new Set() });
  mockService.countFamilyMembers.mockReturnValue(0);
  mockService.loadScenePool.mockImplementation((_db: unknown, _pid: unknown, sceneId: unknown) => {
    if (sceneId === 'db-from') {
      return [
        poolTrack(),
        poolTrack({ dbId: 'src-pad', engineTrackId: 'eng-src-pad', name: 'Warm Pad', role: 'pads' }),
        poolTrack({ dbId: 'src-loop-a', engineTrackId: 'eng-loop-a', name: 'Break Loop', role: null, family: 'loops', pluginId: '@signalsandsorcery/loops' }),
      ];
    }
    if (sceneId === 'db-to') {
      return [
        poolTrack({ dbId: 'src-b', engineTrackId: 'eng-src-b', name: 'Drop Bass' }),
        poolTrack({ dbId: 'src-loop-b', engineTrackId: 'eng-loop-b', name: 'Drop Loop', role: null, family: 'loops', pluginId: '@signalsandsorcery/loops' }),
      ];
    }
    return [];
  });
  mockService.runTransitionCrossfade.mockResolvedValue({
    groupId: 'layer-o',
    family: 'synth',
    sliderPos: 0.5,
    originLayer: { dbId: 'layer-o', engineTrackId: 'eng-layer-o', name: 'Verse Bass (xf out)', soundLabel: 'Sub' },
    targetLayer: { dbId: 'layer-t', engineTrackId: 'eng-layer-t', name: 'Drop Bass (xf in)', soundLabel: 'Reese' },
    noteCount: 12,
    transitionSceneId: 'db-tr',
  });
  mockService.runTransitionFade.mockResolvedValue({
    family: 'synth',
    direction: 'out',
    gesture: 'volume',
    effect: 'fade',
    sliderPos: 0.5,
    layer: { dbId: 'layer-f', engineTrackId: 'eng-layer-f', name: 'Warm Pad (fade out)', soundLabel: 'Air' },
    noteCount: 8,
    transitionSceneId: 'db-tr',
  });
  mockService.findMemberTable.mockReturnValue('tracks');
  mockService.removeTransitionMembers.mockResolvedValue({
    removedTrackDbIds: ['layer-o', 'layer-t'],
    freedSourceDbIds: ['src-a', 'src-b'],
  });
});

describe('transition_add_crossfade — gates + validation matrix', () => {
  it('fails with no_project_bound when unbound', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    const result = await transition_add_crossfade.handler({ originTrack: 'bass', targetTrack: 'bass' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
  });

  it('refuses while a transition render holds the lock', async () => {
    mockIsRendering.mockReturnValue(true);
    const result = await transition_add_crossfade.handler({ originTrack: 'bass', targetTrack: 'bass' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('TRANSITION_RENDER_IN_PROGRESS');
  });

  it('rejects an out-of-range sliderPos with validation_failed', async () => {
    const result = await transition_add_crossfade.handler({ originTrack: 'a', targetTrack: 'b', sliderPos: 1.5 });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
    expect(result.error).toContain('sliderPos');
  });
});

// Off a core project which transition, its pools and its layers were the retired music DB's (D-672): after their gates the
// add tools answer a job that fails (they keep their async-job shape, the manifest's asyncJob) and transition_remove
// refuses. On a core project all three are core-routed (core-transitions.j3, core-perf-deck-handlers.s642).
describe('off a core project (the retired music DB)', () => {
  it.each([
    ['transition_add_crossfade', () => transition_add_crossfade.handler, { originTrack: 'Verse Bass', targetTrack: 'Drop Bass' }],
    ['transition_add_fade', () => transition_add_fade.handler, { track: 'Warm Pad' }],
  ])('%s queues a job that fails, running no workflow', async (name, handler, args) => {
    const { queued, jobStatus, jobError } = await driveJob(handler(), args);
    expect(queued.changes?.jobId).toBeDefined();
    expect(jobStatus).toBe('failed');
    expect(jobError).toContain(`${name}: the active transition`);
    expect(mockService.runTransitionCrossfade).not.toHaveBeenCalled();
    expect(mockService.runTransitionFade).not.toHaveBeenCalled();
  });

  it('transition_remove refuses, removing nothing', async () => {
    await expect(transition_remove.handler({ target: 'layer-o' })).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
    expect(mockService.removeTransitionMembers).not.toHaveBeenCalled();
  });
});

describe('registration surface', () => {
  it('the tools are project-scoped, deferred, and declare what they emit', () => {
    expect(transitionDesignerTools.map((t) => t.name)).toEqual([
      'transition_add_crossfade',
      'transition_add_fade',
      'transition_move',
      'transition_remove',
    ]);
    for (const tool of transitionDesignerTools) {
      expect(tool.scope).toBe('project');
      expect(tool.deferLoading).toBe(true);
      expect((tool.emits && tool.emits.length) || tool.emitsNone).toBeTruthy();
      expect(tool.description).toContain('WHEN TO USE');
      expect(tool.description).toContain('WHEN NOT TO USE');
    }
  });
});
