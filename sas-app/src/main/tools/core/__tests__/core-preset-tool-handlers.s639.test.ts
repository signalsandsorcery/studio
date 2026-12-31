/**
 * @jest-environment node
 *
 * S-639 B3 (D-499 headless parity): a synth track's Surge XT preset on a core project, through the registry, each
 * step the owning panel's routed host method (recorded): dsl_shuffle_preset → shufflePreset (the previous name read
 * from the panel's data), dsl_set_preset → (loadSynthPlugin when the track has no instrument) setPluginState then the
 * name into the panel's data; another instrument is refused; dsl_list_presets runs as it is. The legacy replies, one
 * plan group per call; never the music DB or the legacy engine (D-452, D-488). The track's own sound history gets the
 * new sound, so that the panel names it and dsl_sound_restore can go back.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
const mockUserData: { dir: string } = { dir: '/nonexistent' };
jest.mock('../../../../shared/paths', () => {
  const actual = jest.requireActual('../../../../shared/paths') as Record<string, unknown>;
  return { ...actual, getConsistentUserDataPath: () => mockUserData.dir };
});
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), on: jest.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => mockUserData.dir, getVersion: () => '0.0.0-test', getName: () => 'sas-test', isPackaged: false, getAppPath: () => '/nonexistent' },
}));
/** The panel door: every host call the tools make, and what it answers (an Error: the host's refusal). */
const mockHost: { calls: Array<{ pluginId: string; method: string; args: unknown[] }>; groups: Array<string | undefined>; answer: (method: string, args: unknown[]) => unknown } = {
  calls: [],
  groups: [],
  answer: () => undefined,
};
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[]): Promise<unknown> => {
    mockHost.calls.push({ pluginId, method, args });
    const { currentCoreWrite } = jest.requireActual('../../../services/core-write-context') as typeof import('../../../services/core-write-context');
    mockHost.groups.push(currentCoreWrite()?.group);
    const a = mockHost.answer(method, args);
    if (a instanceof Error) throw a;
    return a;
  },
}));
/** The core's scan list (plugin-scan-cache.ts): the name → id the C++ engine's load-by-name looked up. */
jest.mock('../../../services/plugin-scan-cache', () => ({
  pluginScanCache: { getAvailableFx: async (): Promise<Array<{ pluginId: string; name: string }>> => [{ pluginId: 'VST3-Warm Room-1a2b3c4d-5e6f7a8b', name: 'Warm Room' }] },
}));
const mockPreset: { byCategory: Record<string, string | null> } = { byCategory: {} };
jest.mock('../../rack-operations', () => ({
  getRandomPresetFromCategory: async (c: string): Promise<string | null> => mockPreset.byCategory[c] ?? null,
}));

/** The machine's built-in Simulacrum preset library (simulacrum-preset-service.ts). */
const mockLibrary: Record<string, Record<string, string>> = {};
jest.mock('../../../../music-engine/services/simulacrum-preset-service', () => {
  const resolvePresetSelection = async (presetQuery: string, categoryInput?: string) => {
    const categories = Object.keys(mockLibrary);
    const trimmed = presetQuery.trim();
    if (categoryInput) {
      const canonical = categories.find((c) => c.toLowerCase() === categoryInput.toLowerCase()) ?? categoryInput;
      const names = Object.keys(mockLibrary[canonical] ?? {});
      const exact = names.find((n) => n === trimmed);
      if (exact) {
        return {
          status: 'resolved' as const,
          preset: { id: `simulacrum:sim_${canonical}_${exact}`, manifestId: exact, name: exact, badgeName: exact, category: canonical, role: 'lead', patchPath: '', sha256: '', shuffleEligible: true, isUserPreset: false, isFavorite: false, isHidden: false, sourcePresetId: exact },
        };
      }
      return { status: 'not_found' as const, categories };
    }
    const all: Array<{ name: string; category: string }> = [];
    for (const cat of categories) {
      for (const n of Object.keys(mockLibrary[cat] ?? {})) all.push({ name: n, category: cat });
    }
    const lower = trimmed.toLowerCase();
    const ciExact = all.filter((p) => p.name.toLowerCase() === lower);
    if (ciExact.length === 1) {
      const hit = ciExact[0]!;
      return {
        status: 'resolved' as const,
        preset: { id: `simulacrum:sim_${hit.category}_${hit.name}`, manifestId: hit.name, name: hit.name, badgeName: hit.name, category: hit.category, role: 'lead', patchPath: '', sha256: '', shuffleEligible: true, isUserPreset: false, isFavorite: false, isHidden: false, sourcePresetId: hit.name },
      };
    }
    if (ciExact.length > 1) return { status: 'ambiguous' as const, matches: ciExact.map((m) => ({ name: m.name, badgeName: `${m.name} (${m.category})`, category: m.category })) };
    const substr = all.filter((p) => p.name.toLowerCase().includes(lower));
    if (substr.length === 1) {
      const hit = substr[0]!;
      return {
        status: 'resolved' as const,
        preset: { id: `simulacrum:sim_${hit.category}_${hit.name}`, manifestId: hit.name, name: hit.name, badgeName: hit.name, category: hit.category, role: 'lead', patchPath: '', sha256: '', shuffleEligible: true, isUserPreset: false, isFavorite: false, isHidden: false, sourcePresetId: hit.name },
      };
    }
    if (substr.length > 1) return { status: 'ambiguous' as const, matches: substr.map((m) => ({ name: m.name, badgeName: `${m.name} (${m.category})`, category: m.category })) };
    return { status: 'not_found' as const, categories };
  };
  const service = {
    getCategories: async (): Promise<string[]> => Object.keys(mockLibrary),
    getPresetsForCategory: async (c: string): Promise<string[]> => Object.keys(mockLibrary[c] ?? {}),
    getPreset: async (c: string, n: string) =>
      mockLibrary[c]?.[n] !== undefined
        ? { name: n, badgeName: n, category: c, state: mockLibrary[c][n], stateBase64: mockLibrary[c][n] }
        : null,
    loadPresetById: async (id: string) => {
      for (const [c, map] of Object.entries(mockLibrary)) {
        for (const [n, st] of Object.entries(map)) {
          if (id === `simulacrum:sim_${c}_${n}`) {
            return { name: n, badgeName: n, category: c, state: st, stateBase64: st };
          }
        }
      }
      return null;
    },
    resolvePresetSelection,
  };
  return { simulacrumPresetService: service, SimulacrumPresetService: jest.fn(() => service) };
});
/** What each track's instrument is (core-plugin-hosting.ts coreTrackInstrumentKind; its own suite tests the read). */
const mockInstrument: Record<string, { kind: 'simulacrum' } | { kind: 'none' } | { kind: 'other'; name: string }> = {};
jest.mock('../../../services/core-plugin-hosting', () => ({
  ...(jest.requireActual('../../../services/core-plugin-hosting') as Record<string, unknown>),
  coreTrackInstrumentKind: async (id: string): Promise<unknown> => mockInstrument[id] ?? { kind: 'simulacrum' },
}));

import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { PluginError } from '../../../../shared/types/plugin-sdk.types';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { JobManager } from '../../../services/job-manager';
import { installFakeCore, uninstallFakeCore, FakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';

type Json = Record<string, unknown>;
const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';

class OwnedFake extends FakeCore {
  own(trackId: string, pluginId: string): void {
    const t = this.track(trackId);
    if (!t) throw new Error(`no track ${trackId}`);
    (t.track as Json).meta = { 'app.owner': pluginId };
  }
}

const registry = ToolRegistry.getInstance();
let dir: string;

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

const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent' });

/** The steps without the reads for the sound history: what the track is asked, and what it had before. */
const steps = () => mockHost.calls.filter((c) => c.method !== 'getTrackPlugins' && c.method !== 'getRawPluginState' && !String(c.args[1]).endsWith(':soundHistory'));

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

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's639-b3-'));
  mockUserData.dir = dir;
  const fake = new OwnedFake();
  fake.own(IDS.lead, SYNTH);
  fake.own(IDS.bass, BASS);
  installFakeCore(fake);
  mockHost.calls = [];
  mockHost.groups = [];
  mockHost.answer = () => undefined;
  for (const k of Object.keys(mockLibrary)) delete mockLibrary[k];
  Object.assign(mockLibrary, { 'Leads-Mid': { 'Warm Keys': 'STATE-WARM', 'Warm Lead': 'STATE-WARMLEAD' }, Keys: { 'Warm Keys': 'STATE-WARM-K', Glass: 'STATE-GLASS' } });
  for (const k of Object.keys(mockInstrument)) delete mockInstrument[k];
  mockPreset.byCategory = {};
  registerTools();
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('routes the two preset writes; the library listing runs as it is', () => {
    for (const t of ['dsl_shuffle_preset', 'dsl_set_preset']) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
    expect(classifyToolForCore('dsl_list_presets')).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
  });
});

describe('dsl_shuffle_preset', () => {
  it("is the panel's shuffle, excluding the panel's current preset; the legacy reply", async () => {
    mockHost.answer = (m) => (m === 'getSceneData' ? 'Old Lead' : m === 'shufflePreset' ? { presetName: 'Glass', presetCategory: 'leads-mid' } : undefined);
    const r = await job(await run('dsl_shuffle_preset', { track: IDS.lead }));
    expect(r).toMatchObject({
      success: true,
      action: 'shuffle_preset',
      message: 'Shuffled preset on "Synth Lead" → Glass (leads-mid)',
      changes: { track: 'Synth Lead', trackId: IDS.lead, presetName: 'Glass', presetCategory: 'leads-mid', previousPresetName: 'Old Lead' },
    });
    expect(steps().map((c) => [c.pluginId, c.method, ...c.args])).toEqual([
      [SYNTH, 'getSceneData', IDS.verse, `track:${IDS.lead}:presetName`],
      [SYNTH, 'shufflePreset', IDS.lead, ['Old Lead']],
    ]);
  });

  it("a host refusal is the job's failure in its words; a track no panel owns is refused before any job", async () => {
    mockHost.answer = (m) => (m === 'shufflePreset' ? new PluginError('INCOMPATIBLE', 'Preset shuffle applies to the default Surge XT synth.') : null);
    const r = await job(await run('dsl_shuffle_preset', { track: IDS.bass }));
    expect(r.success).toBe(false);
    expect(String(r.message)).toMatch(/Failed to shuffle preset: .*default Surge XT synth/);
    mockHost.calls = [];
    const n = await run('dsl_shuffle_preset', { track: IDS.lead2 });
    expect(n.success).toBe(false);
    expect(mockHost.calls).toEqual([]);
  });
});

describe('dsl_set_preset', () => {
  it('applies the named preset with setRawPluginState, keeps its name in the panel data, all in ONE plan group', async () => {
    mockHost.answer = (m) => (m === 'getSceneData' ? null : undefined);
    const r = await job(await run('dsl_set_preset', { track: IDS.lead, preset: 'glass' }));
    expect(r).toMatchObject({
      success: true,
      action: 'set_preset',
      message: 'Set preset on "Synth Lead" → Glass (Keys)',
      changes: { track: 'Synth Lead', trackId: IDS.lead, presetName: 'Glass', presetCategory: 'Keys' },
    });
    expect(steps().map((c) => [c.method, ...c.args])).toEqual([
      ['getSceneData', IDS.verse, `track:${IDS.lead}:presetName`],
      ['setRawPluginState', IDS.lead, 0, 'STATE-GLASS'],
      ['setSceneData', IDS.verse, `track:${IDS.lead}:presetName`, 'Glass'],
      ['setSceneData', IDS.verse, `track:${IDS.lead}:presetCategory`, 'Keys'],
    ]);
    expect(mockHost.groups[0]).toMatch(/^plan:/);
    expect(new Set(mockHost.groups).size).toBe(1);
  });

  it('loads Simulacrum first on a track with no instrument; refuses another instrument and changes nothing', async () => {
    mockInstrument[IDS.lead] = { kind: 'none' };
    const r = await job(await run('dsl_set_preset', { track: IDS.lead, preset: 'Warm Lead' }));
    expect(r.success).toBe(true);
    expect(steps().map((c) => c.method)).toEqual(['getSceneData', 'loadSynthPlugin', 'setRawPluginState', 'setSceneData', 'setSceneData']);
    expect(mockHost.calls[1].args).toEqual([IDS.lead, 'Simulacrum']);
    // the four host writes (load, state, name, category) are ONE plan group: one undo step (red team B3 NIT)
    const writes = mockHost.calls.map((c, i) => [c.method, mockHost.groups[i]] as const).filter(([m]) => !m.startsWith('get'));
    expect(writes.map(([m]) => m)).toEqual(['loadSynthPlugin', 'setRawPluginState', 'setSceneData', 'setSceneData']);
    expect(writes[0][1]).toMatch(/^plan:/);
    expect(new Set(writes.map(([, g]) => g)).size).toBe(1);
    mockHost.calls = [];
    mockHost.groups = [];
    mockInstrument[IDS.bass] = { kind: 'other', name: 'TAL-BassLine-101' };
    const o = await job(await run('dsl_set_preset', { track: IDS.bass, preset: 'Glass' }));
    expect(o.success).toBe(false);
    expect(String(o.message)).toMatch(/plays "TAL-BassLine-101".*nothing was changed/);
    expect(steps().map((c) => c.method)).toEqual(['getSceneData']);
  });

  it('Simulacrum loaded but its state refused: the reply says the load happened (red team B3 NIT)', async () => {
    mockInstrument[IDS.lead] = { kind: 'none' };
    mockHost.answer = (m) => (m === 'setRawPluginState' ? new PluginError('ENGINE_ERROR', 'the new engine could not read this state.') : null);
    const r = await job(await run('dsl_set_preset', { track: IDS.lead, preset: 'Glass' }));
    expect(String(r.message)).toMatch(/Simulacrum was loaded on "Synth Lead"; its preset was not applied: .*could not read this state\.$/);
    expect(steps().map((c) => c.method)).toEqual(['getSceneData', 'loadSynthPlugin', 'setRawPluginState']);
  });

  it("the legacy selection replies: not found (with the list pointer), ambiguous (the options), an engine refusal", async () => {
    const nf = await run('dsl_set_preset', { track: IDS.lead, preset: 'Nope' });
    expect(nf).toMatchObject({ success: false, message: "Preset not found: 'Nope'", error: 'Preset not found', changes: { availableCategories: ['Leads-Mid', 'Keys'] } });
    const amb = await run('dsl_set_preset', { track: IDS.lead, preset: 'warm keys' });
    expect(amb).toMatchObject({ success: false, error: 'Clarification required', changes: { candidates: [{ name: 'Warm Keys', category: 'Leads-Mid' }, { name: 'Warm Keys', category: 'Keys' }] } });
    const cat = await job(await run('dsl_set_preset', { track: IDS.lead, preset: 'Warm Keys', category: 'keys' }));
    expect(cat).toMatchObject({ success: true, changes: { presetName: 'Warm Keys', presetCategory: 'Keys' } });
    expect(mockHost.calls.find((c) => c.method === 'setRawPluginState')?.args).toEqual([IDS.lead, 0, 'STATE-WARM-K']);
    mockHost.calls = [];
    mockHost.answer = (m) => (m === 'setRawPluginState' ? new PluginError('ENGINE_ERROR', 'the new engine could not read this state') : null);
    const bad = await job(await run('dsl_set_preset', { track: IDS.lead, preset: 'Glass' }));
    expect(String(bad.message)).toMatch(/Simulacrum rejected the preset state for "Synth Lead": .*could not read/);
    expect(steps().map((c) => c.method)).toEqual(['getSceneData', 'setRawPluginState']);
  });
});

describe("the track's sound history", () => {
  const plugins = [{ index: 0, name: 'Simulacrum', type: 'Internal', role: 'instrument', instrumentId: 'internal:simulacrum' }];
  const sound = (state: string) => ({ state, stateType: 'raw', instrumentId: 'internal:simulacrum' });
  const key = `track:${IDS.lead}:soundHistory`;
  /** A track that plays `state` and keeps what the panel's data is given. */
  const track = (state: string): Record<string, unknown> => {
    const data: Record<string, unknown> = { [`track:${IDS.lead}:presetName`]: 'Old Lead' };
    mockHost.answer = (m, args) => {
      if (m === 'getTrackPlugins') return plugins;
      if (m === 'getRawPluginState') return state;
      if (m === 'getSceneData') return data[String(args[1])] ?? null;
      if (m === 'setSceneData') data[String(args[1])] = args[2];
      if (m === 'setRawPluginState') state = String(args[2]);
      if (m === 'shufflePreset') { state = 'STATE-DICE'; return { presetName: 'Dice', presetCategory: 'Keys' }; }
      return undefined;
    };
    return data;
  };

  it('gets the sound a command sets, after the one before it, in the command\'s one plan group', async () => {
    const data = track('STATE-OLD');
    await job(await run('dsl_set_preset', { track: IDS.lead, preset: 'glass' }));
    expect(data[key]).toEqual({ entries: [{ descriptor: sound('STATE-OLD'), label: 'Old Lead' }, { descriptor: sound('STATE-GLASS'), label: 'Glass' }], cursor: 1 });
    expect(new Set(mockHost.groups).size).toBe(1);
    await job(await run('dsl_shuffle_preset', { track: IDS.lead }));
    expect(data[key]).toMatchObject({ entries: [{ label: 'Old Lead' }, { label: 'Glass' }, { descriptor: sound('STATE-DICE'), label: 'Dice' }], cursor: 2 });
  });

  it('a history that cannot be read is left alone, and the sound is still set', async () => {
    const data = track('STATE-OLD'), answer = mockHost.answer;
    mockHost.answer = (m, args) => (m === 'getSceneData' && args[1] === key ? new PluginError('ENGINE_ERROR', 'not now') : answer(m, args));
    expect((await job(await run('dsl_set_preset', { track: IDS.lead, preset: 'glass' }))).success).toBe(true);
    expect(data).not.toHaveProperty([key]);
  });
});
