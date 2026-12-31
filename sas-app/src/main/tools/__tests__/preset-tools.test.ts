/**
 * Tests for preset-tools (dsl_shuffle_preset).
 *
 * Mirrors the UI 🎲 button on a synth track row. Because the tool wires
 * through several services, the test mocks every collaborator the handler
 * touches, then asserts the structured remediation envelopes the agent
 * relies on for recovery.
 */

const mockEngine = {
  getTrackList: jest.fn(),
  loadPlugin: jest.fn(),
  setPluginState: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
}));

const mockProjectBindingService = {
  getCurrentProject: jest.fn(),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

const mockDb = {
  prepare: jest.fn(),
};

const mockGetRandomPreset = jest.fn();
const mockGetCategories = jest.fn();
const mockGetPresetsForCategory = jest.fn();
const mockGetPreset = jest.fn();

jest.mock('../../../music-engine/services/engine-preset-service', () => ({
  EnginePresetService: jest.fn().mockImplementation(() => ({
    getRandomPreset: mockGetRandomPreset,
    getCategories: mockGetCategories,
    getPresetsForCategory: mockGetPresetsForCategory,
    getPreset: mockGetPreset,
  })),
}));

jest.mock('../../../music-engine/services/simulacrum-preset-service', () => {
  const buildAll = async (categoryFilter?: string | null, searchFilter?: string | null) => {
    const categories = (await mockGetCategories()) as string[];
    const strippedCat = categoryFilter ? categoryFilter.trim().replace(/-(Low|Hi|Mid)$/i, '').toLowerCase() : null;
    const items: Array<{
      id: string;
      manifestId: string;
      name: string;
      badgeName: string;
      category: string;
      role: string;
      patchPath: string;
      sha256: string;
      shuffleEligible: boolean;
      isUserPreset: boolean;
      isFavorite: boolean;
      isHidden: boolean;
      sourcePresetId: string;
    }> = [];
    for (const cat of categories) {
      const catStripped = cat.replace(/-(Low|Hi|Mid)$/i, '').toLowerCase();
      if (strippedCat && cat.toLowerCase() !== categoryFilter!.trim().toLowerCase() && catStripped !== strippedCat) {
        continue;
      }
      const names = (await mockGetPresetsForCategory(cat)) as string[];
      for (const name of names) {
        if (searchFilter && !name.toLowerCase().includes(searchFilter.trim().toLowerCase())) continue;
        items.push({
          id: `simulacrum:sim_${cat}_${name}`,
          manifestId: `sim_${cat}_${name}`,
          name,
          badgeName: `${name} (${cat})`,
          category: cat,
          role: 'lead',
          patchPath: '',
          sha256: '',
          shuffleEligible: true,
          isUserPreset: false,
          isFavorite: false,
          isHidden: false,
          sourcePresetId: `simulacrum:sim_${cat}_${name}`,
        });
      }
    }
    return items;
  };
  const service = {
    getCategories: () => mockGetCategories(),
    getPresetsForCategory: (c: string) => mockGetPresetsForCategory(c),
    getPreset: (c: string, n: string) => mockGetPreset(c, n),
    getRandomPreset: (c: string, ex?: unknown) => mockGetRandomPreset(c, ex),
    listPresets: (opts?: { category?: string | null; search?: string | null }) =>
      buildAll(opts?.category ?? null, opts?.search ?? null),
    resolvePresetSelection: async (presetName: string, category?: string) => {
      let categories: string[];
      try {
        categories = (await mockGetCategories()) as string[];
      } catch (err: unknown) {
        return { status: 'unavailable' as const, error: err instanceof Error ? err.message : String(err) };
      }
      if (category) {
        const canonical = categories.find((c) => c.toLowerCase() === category.toLowerCase()) ?? category;
        const names = ((await mockGetPresetsForCategory(canonical).catch(() => [])) as string[]) ?? [];
        const exact = names.find((n) => n === presetName);
        if (exact) {
          return {
            status: 'resolved' as const,
            preset: { id: `simulacrum:sim_${canonical}_${exact}`, name: exact, badgeName: `${exact} (${canonical})`, category: canonical },
          };
        }
        return { status: 'not_found' as const, categories };
      }
      const all = await buildAll(null, null);
      const lowered = presetName.toLowerCase();
      const ciExact = all.filter((p) => p.name.toLowerCase() === lowered);
      if (ciExact.length === 1) return { status: 'resolved' as const, preset: ciExact[0]! };
      if (ciExact.length > 1) return { status: 'ambiguous' as const, matches: ciExact };
      const substr = all.filter((p) => p.name.toLowerCase().includes(lowered));
      if (substr.length === 1) return { status: 'resolved' as const, preset: substr[0]! };
      if (substr.length > 1) return { status: 'ambiguous' as const, matches: substr };
      return { status: 'not_found' as const, categories };
    },
  };
  return {
    simulacrumPresetService: service,
    SimulacrumPresetService: jest.fn(() => service),
  };
});

const mockGetPluginIndexSafe = jest.fn();

jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: mockGetPluginIndexSafe,
}));

jest.mock('../../services/debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

const mockBuildPresetCategory = jest.fn();

jest.mock('../../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: (...args: unknown[]) => mockBuildPresetCategory(...args),
}));

// Semantic retrieval (the default-ON SAS_SEMANTIC_PATCHES path). Default null
// = "no semantic match", so legacy tests fall through to the random pick.
const mockGetSemanticPreset = jest.fn().mockResolvedValue(null as unknown);
jest.mock('../../services/preset-retrieval-service', () => ({
  semanticPatchesEnabled: jest.fn().mockReturnValue(true),
  getPresetRetrievalService: jest.fn(() => ({ getSemanticPreset: mockGetSemanticPreset })),
}));

// Scene plugin_data — where generator panels store the per-track prompt.
const mockPdsGet = jest.fn().mockReturnValue(null as unknown);
jest.mock('../../services/plugin-data-service', () => ({
  PluginDataService: jest.fn().mockImplementation(() => ({
    get: mockPdsGet,
    set: jest.fn(),
  })),
}));

// Sound-history append is exercised elsewhere; here it would run against the
// mocked PluginDataService whenever the row carries a synth plugin_id.
jest.mock('../../services/sound-history-store', () => ({
  appendEntry: jest.fn(),
}));

import { dsl_shuffle_preset, dsl_set_preset, dsl_list_presets } from '../preset-tools';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../job-tools';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

function dbReturns(row: unknown): void {
  // track_freezes must report "not frozen" — tracks here are live, and the
  // §8.1 freeze edit-gate in findTrackBySelector queries it before shuffles.
  mockDb.prepare.mockImplementation((sql: string) => ({
    get: jest.fn().mockReturnValue(sql.includes('track_freezes') ? undefined : row),
  }));
}

/** Reset JobManager between tests so jobIds don't leak. */
function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

/**
 * Drive a shuffle handler through its async-job to terminal state.
 * Sync gate failures return early with no jobId; this helper still surfaces
 * those as `queued` so existing remediation assertions can run against the
 * pre-queue envelope.
 */
async function driveShuffle(args: Record<string, unknown>): Promise<{
  queued: Awaited<ReturnType<typeof dsl_shuffle_preset.handler>>;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await dsl_shuffle_preset.handler(args);
  const jobId = (queued.changes as Record<string, unknown> | undefined)?.jobId as
    | string
    | undefined;
  if (!jobId) {
    return { queued, workflowResult: null, jobError: undefined, jobStatus: undefined };
  }
  let stillWaiting = true;
  let waited;
  const deadline = Date.now() + 5000;
  while (stillWaiting && Date.now() < deadline) {
    waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    stillWaiting = (waited.changes as Record<string, unknown> | undefined)?.stillWaiting === true;
  }
  if (!waited) throw new Error(`driveShuffle: jobId=${jobId} timed out`);
  const changes = waited.changes as Record<string, unknown>;
  const inner = changes.result as Record<string, unknown> | undefined;
  return {
    queued,
    workflowResult: inner ?? null,
    jobError: changes.error as string | undefined,
    jobStatus: changes.status as string | undefined,
  };
}

describe('dsl_shuffle_preset (async-job-wrapped)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();

    // Sane defaults — most tests just override the failing piece.
    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-uuid',
      activeSceneId: 'scene-uuid',
    });
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: 'engine-track-1001', name: 'Snare' }],
    });
    dbReturns({
      id: 'db-track-uuid',
      role: 'snares',
      midi_data: '{"notes":[{"pitch":38}]}',
      preset_state: '{"synth":{"name":"Old Snare"}}',
    });
    mockBuildPresetCategory.mockReturnValue('snares');
    mockGetRandomPreset.mockResolvedValue({
      name: 'Tight Snap',
      category: 'snares',
      state: 'base64-state',
    });
    mockGetPluginIndexSafe.mockResolvedValue({
      found: true,
      pluginIndex: 2,
      pluginInfo: { name: 'Surge XT' },
    });
    mockEngine.setPluginState.mockResolvedValue({ ok: true });
  });

  describe('failure paths', () => {
    // Off a core project the track's row was the retired music DB's (D-672): the job refuses, in its caught envelope.
    // On a core project dsl_shuffle_preset is core-routed (core-preset-tool-handlers.s639).
    it('off a core project the job fails at the track row', async () => {
      const { queued, jobStatus, jobError } = await driveShuffle({ track: 'Snare' });
      expect(queued.changes?.jobId).toBeDefined();
      expect(jobStatus).toBe('failed');
      expect(jobError).toMatch(/^Failed to shuffle preset: .*\(dsl_shuffle_preset: Snare\)$/);
    });

    it('returns no_project_bound remediation SYNCHRONOUSLY (no jobId) when no project is loaded', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);

      const { queued } = await driveShuffle({ track: 'Snare' });

      expect(queued.success).toBe(false);
      // Note: remediation.category is set by requireProjectAsync (a sync gate)
      // — the failure must surface synchronously, not as a queued job.
      expect(queued.changes?.jobId).toBeUndefined();
      expect(queued.remediation?.category).toBe('no_project_bound');
    });

    it('returns track_not_found remediation SYNCHRONOUSLY when the selector matches nothing', async () => {
      mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });

      const { queued } = await driveShuffle({ track: 'Phantom' });

      expect(queued.success).toBe(false);
      expect(queued.changes?.jobId).toBeUndefined();
      expect(queued.remediation?.category).toBe('track_not_found');
    });

  });

  describe('AST contract', () => {
    it('exposes the friendly cli alias and required input schema', () => {
      expect(dsl_shuffle_preset.cli?.command).toBe('track shuffle-preset');
      expect(dsl_shuffle_preset.inputSchema.required).toEqual(['track']);
      expect(dsl_shuffle_preset.outputSchema?.required).toEqual(
        expect.arrayContaining(['track', 'trackId', 'presetName', 'presetCategory']),
      );
    });
  });
});

// ---------------------------------------------------------------------------
// dsl_set_preset / dsl_list_presets (Phase 2 — preset by name)
// ---------------------------------------------------------------------------

/** Drive dsl_set_preset through its async job to terminal state. */
async function driveSetPreset(args: Record<string, unknown>): Promise<{
  queued: OperationResult;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await dsl_set_preset.handler(args);
  const jobId = (queued.changes as Record<string, unknown> | undefined)?.jobId as
    | string
    | undefined;
  if (!jobId) {
    return { queued, workflowResult: null, jobError: undefined, jobStatus: undefined };
  }
  let stillWaiting = true;
  let waited;
  const deadline = Date.now() + 5000;
  while (stillWaiting && Date.now() < deadline) {
    waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    stillWaiting = (waited.changes as Record<string, unknown> | undefined)?.stillWaiting === true;
  }
  if (!waited) throw new Error(`driveSetPreset: jobId=${jobId} timed out`);
  const changes = waited.changes as Record<string, unknown>;
  const inner = changes.result as Record<string, unknown> | undefined;
  return {
    queued,
    workflowResult: inner ?? null,
    jobError: changes.error as string | undefined,
    jobStatus: changes.status as string | undefined,
  };
}

/** Manifest fixture: two categories, names chosen to exercise every match tier. */
function wirePresetLibrary(): void {
  mockGetCategories.mockResolvedValue(['Basses-Low', 'Keys']);
  mockGetPresetsForCategory.mockImplementation((category: string) => {
    if (category.toLowerCase() === 'basses-low') {
      return Promise.resolve(['Deep Sub', 'Warm Growl']);
    }
    if (category.toLowerCase() === 'keys') {
      return Promise.resolve(['Warm Keys', 'Glass Keys', 'Deep Sub']);
    }
    return Promise.resolve([]);
  });
  mockGetPreset.mockImplementation((category: string, name: string) =>
    Promise.resolve({ name, category, state: `state-of-${name}` }),
  );
}

describe('dsl_set_preset (async-job-wrapped)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();

    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-uuid',
      activeSceneId: 'scene-uuid',
    });
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: 'engine-track-1001', name: 'Lead' }],
    });
    dbReturns({
      id: 'db-track-uuid',
      role: 'lead',
      midi_data: null,
      preset_state: '{"synth":{"name":"Old Lead"},"pluginState":"old-state"}',
    });
    wirePresetLibrary();
    mockGetPluginIndexSafe.mockResolvedValue({
      found: true,
      pluginIndex: 2,
      pluginInfo: { name: 'Surge XT' },
    });
    mockEngine.setPluginState.mockResolvedValue({ ok: true });
  });

  describe('preset resolution', () => {

    it('with category → exact match only (near-miss fails with a dsl_list_presets pointer)', async () => {
      const { queued } = await driveSetPreset({
        track: 'Lead',
        preset: 'deep sub', // wrong case — category mode is exact
        category: 'Basses-Low',
      });

      expect(queued.success).toBe(false);
      expect(queued.changes?.jobId).toBeUndefined();
      expect(queued.remediation?.category).toBe('unsupported_value');
      expect(queued.nextSteps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ mcp: expect.objectContaining({ tool: 'dsl_list_presets' }) }),
        ]),
      );
    });

    it('ambiguous name → clarification with "name (category)" options, SYNCHRONOUS (no job)', async () => {
      // 'Deep Sub' exists in BOTH categories.
      const { queued } = await driveSetPreset({ track: 'Lead', preset: 'Deep Sub' });

      expect(queued.success).toBe(false);
      expect(queued.changes?.jobId).toBeUndefined();
      expect(queued.remediation?.category).toBe('clarification_needed');
      expect(queued.clarification?.options).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: 'Deep Sub (Basses-Low)' }),
          expect.objectContaining({ label: 'Deep Sub (Keys)' }),
        ]),
      );
      // Each option carries the disambiguated retry args.
      expect(queued.clarification?.options[0].mcp).toMatchObject({
        tool: 'dsl_set_preset',
        args: expect.objectContaining({ category: expect.any(String) }),
      });
    });

    it('ambiguous substring → clarification too', async () => {
      const { queued } = await driveSetPreset({ track: 'Lead', preset: 'warm' });

      expect(queued.success).toBe(false);
      expect(queued.remediation?.category).toBe('clarification_needed');
      expect(queued.clarification?.options.length).toBe(2); // Warm Growl + Warm Keys
    });

    it('missing preset → unsupported_value + dsl_list_presets nextStep, SYNCHRONOUS', async () => {
      const { queued } = await driveSetPreset({ track: 'Lead', preset: 'Nonexistent Pad' });

      expect(queued.success).toBe(false);
      expect(queued.changes?.jobId).toBeUndefined();
      expect(queued.remediation?.category).toBe('unsupported_value');
      expect(queued.changes?.availableCategories).toEqual(['Basses-Low', 'Keys']);
      expect(queued.nextSteps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ mcp: expect.objectContaining({ tool: 'dsl_list_presets' }) }),
        ]),
      );
    });

    it('library unavailable → unsupported_value with the staging hint', async () => {
      mockGetCategories.mockRejectedValue(new Error('manifest missing'));
      const { queued } = await driveSetPreset({ track: 'Lead', preset: 'Warm Keys' });

      expect(queued.success).toBe(false);
      expect(queued.remediation?.category).toBe('unsupported_value');
      expect(queued.error).toContain('manifest missing');
    });
  });

  describe('sync gates', () => {
    // Off a core project the track's row was the retired music DB's (D-672): the job refuses after the preset resolves.
    // On a core project dsl_set_preset is core-routed (core-preset-tool-handlers.s639).
    it('off a core project a resolved preset queues a job that fails at the track row', async () => {
      const { queued, jobStatus, jobError } = await driveSetPreset({ track: 'Lead', preset: 'Deep Sub', category: 'Basses-Low' });
      expect(queued.changes?.jobId).toBeDefined();
      expect(jobStatus).toBe('failed');
      expect(jobError).toMatch(/dsl_set_preset: /);
    });

    it('no project → no_project_bound with no jobId', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);
      const { queued } = await driveSetPreset({ track: 'Lead', preset: 'Warm Keys' });
      expect(queued.success).toBe(false);
      expect(queued.changes?.jobId).toBeUndefined();
      expect(queued.remediation?.category).toBe('no_project_bound');
    });

    it('unresolvable track → track_not_found with no jobId', async () => {
      mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
      const { queued } = await driveSetPreset({ track: 'Phantom', preset: 'Warm Keys' });
      expect(queued.success).toBe(false);
      expect(queued.changes?.jobId).toBeUndefined();
      expect(queued.remediation?.category).toBe('track_not_found');
    });
  });

  it('declares the preset:loaded emit contract and required inputs', () => {
    expect(dsl_set_preset.emits).toEqual(['preset:loaded']);
    expect(dsl_set_preset.inputSchema.required).toEqual(['track', 'preset']);
  });
});

describe('dsl_list_presets', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    wirePresetLibrary();
  });

  it('lists every preset with its category (default limit)', async () => {
    const result = await dsl_list_presets.handler({});

    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({
      categories: ['Basses-Low', 'Keys'],
      total: 5,
    });
    expect((result.changes as { presets: unknown[] }).presets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Deep Sub', category: 'Basses-Low' }),
        expect.objectContaining({ name: 'Warm Keys', category: 'Keys' }),
      ]),
    );
    expect((result.changes as Record<string, unknown>).truncated).toBeUndefined();
  });

  it('filters by category (case-insensitive)', async () => {
    const result = await dsl_list_presets.handler({ category: 'basses-low' });

    expect(result.success).toBe(true);
    const presets = (result.changes as { presets: Array<{ category: string }> }).presets;
    expect(presets).toHaveLength(2);
    expect(presets.every((p) => p.category === 'Basses-Low')).toBe(true);
  });

  it('unknown category → unsupported_value listing the real ones', async () => {
    const result = await dsl_list_presets.handler({ category: 'Flutes' });

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(result.changes?.categories).toEqual(['Basses-Low', 'Keys']);
  });

  it('search filters names case-insensitively', async () => {
    const result = await dsl_list_presets.handler({ search: 'warm' });

    expect(result.success).toBe(true);
    const presets = (result.changes as { presets: Array<{ name: string }> }).presets;
    expect(presets.map((p) => p.name).sort()).toEqual(['Warm Growl', 'Warm Keys']);
  });

  it('limit truncates and flags it', async () => {
    const result = await dsl_list_presets.handler({ limit: 2 });

    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ total: 5, truncated: true });
    expect((result.changes as { presets: unknown[] }).presets).toHaveLength(2);
  });

  it('library unavailable → unsupported_value', async () => {
    mockGetCategories.mockRejectedValue(new Error('manifest missing'));
    const result = await dsl_list_presets.handler({});

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
  });

  it('is deferred (reached via tool_search, not the default surface)', () => {
    expect(dsl_list_presets.deferLoading).toBe(true);
  });
});
