/**
 * @jest-environment node
 *
 * S-639 B2 (D-499 headless parity): tracks and instruments on a core project, through the registry, each step a
 * panel's routed host method (recorded): dsl_track_create → the role's panel's createTrack (empty, active scene only),
 * rack_set_instrument → loadSynthPlugin 'Simulacrum', dsl_set_instrument_sampler → setTrackInstrumentSampler; the
 * machine reads (list_instruments, CheckSurgeXTLoadable) run as they are. Never the music DB or the legacy engine.
 *
 * (The setup below is B1's.)
 * S-639 B1 (D-499 headless parity): a track's effects by description on a project of the engine core, through the
 * registry, each step the OWNING PANEL's routed host method (recorded here: the host door is the core host handlers'
 * own suites' subject): dsl_fx_remove → removePlugin, dsl_fx_set_bypass → setTrackExternalFxEnabled,
 * dsl_load_fx_chain → removePlugin from the chain's end (clearExisting) then loadTrackExternalFx, rack_apply_random_fx
 * → loadTrackExternalFx per category. The legacy replies; a track no panel owns is refused in words; a host refusal
 * is the tool's failure; the music DB and the legacy engine are never touched (D-452, D-488).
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
const mockHost: { calls: Array<{ pluginId: string; method: string; args: unknown[] }>; answer: (method: string, args: unknown[]) => unknown } = {
  calls: [],
  answer: () => undefined,
};
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[]): Promise<unknown> => {
    mockHost.calls.push({ pluginId, method, args });
    const a = mockHost.answer(method, args);
    if (a instanceof Error) throw a;
    return a;
  },
  panelMaxTracks: (pluginId: string): number | undefined => (pluginId === '@signalsandsorcery/pad-generator' ? 4 : undefined),
  assertPanelSceneMeter: async (): Promise<void> => undefined,
}));
/** S-639 B2b: the any-scene insert (core-plugin-hosting.ts coreInsertPanelTrack; its own suite proves the document). */
const mockInsert: { calls: Array<[string, string, Record<string, unknown>]>; answer: () => unknown } = { calls: [], answer: () => ({ id: 'ins-1', name: 'Pad B', dbId: 'ins-1', role: 'pads', instrumentPluginId: null, instrumentName: null }) };
jest.mock('../../../services/core-plugin-hosting', () => ({
  ...(jest.requireActual('../../../services/core-plugin-hosting') as Record<string, unknown>),
  coreInsertPanelTrack: async (pluginId: string, sceneId: string, opts: Record<string, unknown>): Promise<unknown> => {
    mockInsert.calls.push([pluginId, sceneId, opts]);
    const a = mockInsert.answer();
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

import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { PluginError } from '../../../../shared/types/plugin-sdk.types';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { installFakeCore, uninstallFakeCore, FakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';

type Json = Record<string, unknown>;
const SYNTH = '@signalsandsorcery/synth-generator';
const PAD = '@signalsandsorcery/pad-generator';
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

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's639-b1-'));
  mockUserData.dir = dir;
  const fake = new OwnedFake();
  fake.own(IDS.lead, SYNTH);
  fake.own(IDS.bass, BASS);
  installFakeCore(fake);
  mockHost.calls = [];
  mockHost.answer = () => undefined;
  mockInsert.calls = [];
  mockInsert.answer = () => ({ id: 'ins-1', name: 'Pad B', dbId: 'ins-1', role: 'pads', instrumentPluginId: null, instrumentName: null });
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
  it('routes the three tools; the scan reads run as they are', () => {
    for (const t of ['dsl_track_create', 'rack_set_instrument', 'dsl_set_instrument_sampler']) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
    for (const t of ['list_instruments', 'list_effects', 'CheckSurgeXTLoadable']) expect(classifyToolForCore(t)).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
  });
});

describe('dsl_track_create', () => {
  it("the role's panel makes the track, empty, in the active scene; the legacy reply", async () => {
    mockHost.answer = () => ({ id: 'new-track-1', name: 'Warm Pad', role: 'pads' });
    const r = await run('dsl_track_create', { name: 'Warm Pad', role: 'pads' });
    expect(r).toMatchObject({ success: true, action: 'track_create', message: "Created track 'Warm Pad' with role 'pads'", changes: { trackId: 'new-track-1', trackGuid: 'new-track-1', sceneId: IDS.verse, panel: PAD } });
    expect(mockHost.calls).toEqual([{ pluginId: PAD, method: 'createTrack', args: [{ name: 'Warm Pad', role: 'pads', loadSynth: false }] }]);
    mockHost.calls = [];
    await run('dsl_track_create', { name: 'Lead' });
    expect(mockHost.calls[0]?.pluginId).toBe(SYNTH);
    mockHost.calls = [];
    await run('dsl_track_create', { role: 'bass' });
    expect(mockHost.calls[0]?.pluginId).toBe(BASS);
  });

  it('S-639 B2b: another scene gets the same empty panel track by one insert, the panels\' active scene untouched', async () => {
    mockInsert.calls = [];
    const r = await run('dsl_track_create', { name: 'Pad B', role: 'pads', sceneId: IDS.chorus });
    expect(r).toMatchObject({ success: true, action: 'track_create', changes: { trackId: 'ins-1', name: 'Pad B', role: 'pads', sceneId: IDS.chorus, panel: PAD } });
    // no panel host call at all (no active-scene move, no UI), the panel's own track limit passed
    expect(mockHost.calls).toEqual([]);
    expect(mockInsert.calls).toEqual([[PAD, IDS.chorus, { name: 'Pad B', role: 'pads', maxTracks: 4, assertSceneMeter: expect.any(Function) }]]);
    // the active scene named explicitly is still the panel's own createTrack
    mockHost.answer = () => ({ id: 'new-track-2', name: 'Here', role: 'leads' });
    await run('dsl_track_create', { name: 'Here', role: 'leads', sceneId: IDS.verse });
    expect(mockHost.calls.map((c) => c.method)).toEqual(['createTrack']);
    expect(mockInsert.calls).toHaveLength(1);
  });

  it('a duplicate name (same role, same scene) answers the legacy refusal before any write; the panel limit refusal is the reply', async () => {
    mockInsert.calls = [];
    expect(await run('dsl_track_create', { name: 'Bass', role: 'bass' })).toMatchObject({ success: false, error: 'Duplicate track name' });
    expect(mockHost.calls).toEqual([]);
    mockHost.answer = () => new PluginError('VALIDATION_ERROR', 'a track named "Bass" already exists');
    expect(await run('dsl_track_create', { name: 'Bass' })).toMatchObject({ success: false, error: 'Duplicate track name' });
    mockInsert.answer = () => new PluginError('TRACK_LIMIT_EXCEEDED', 'Plugin "x" has reached the maximum of 4 tracks');
    const lim = await run('dsl_track_create', { name: 'P9', role: 'pads', sceneId: IDS.chorus });
    expect(lim).toMatchObject({ success: false, message: 'Failed to create track' });
    expect(String(lim.error)).toMatch(/maximum of 4 tracks/);
  });
});

describe('rack_set_instrument / dsl_set_instrument_sampler', () => {
  it("loads the built-in synth through the owning panel's loadSynthPlugin; the legacy reply (presetPath is a no-op)", async () => {
    mockHost.answer = () => 0;
    const r = await run('rack_set_instrument', { trackGuid: IDS.bass, presetPath: '/p/Sub.fxp' });
    expect(r).toMatchObject({ success: true, changes: { trackId: IDS.bass, pluginIndex: 0, presetApplied: false } });
    expect(r.message).toMatch(/presetPath="Sub.fxp" was accepted but is currently a no-op/);
    expect(mockHost.calls).toEqual([{ pluginId: BASS, method: 'loadSynthPlugin', args: [IDS.bass, 'Simulacrum'] }]);
    mockHost.answer = () => new PluginError('PLUGIN_NOT_FOUND', 'the synth is not there');
    expect(await run('rack_set_instrument', { trackGuid: IDS.bass })).toMatchObject({ success: false, message: 'Failed to load instrument plugin' });
    expect(await run('rack_set_instrument', {})).toMatchObject({ success: false, message: 'Track identifier required' });
  });

  it('sets the zones through setTrackInstrumentSampler after the legacy checks', async () => {
    const zones = [
      { samplePath: '/s/C3.wav', rootKey: 48, minKey: 0, maxKey: 59 },
      { samplePath: '/s/C4.wav', rootKey: 60, minKey: 60, maxKey: 127, openEnded: true },
    ];
    const r = await run('dsl_set_instrument_sampler', { track: IDS.lead, name: 'Soft Piano', zones });
    expect(r).toMatchObject({ success: true, message: 'Assigned "Soft Piano" (2 zones) to "Synth Lead"', changes: { trackId: IDS.lead, zoneCount: 2 } });
    expect(mockHost.calls).toEqual([
      { pluginId: SYNTH, method: 'setTrackInstrumentSampler', args: [IDS.lead, { name: 'Soft Piano', zones: zones.map((z) => ({ ...z, openEnded: z.openEnded === true })) }] },
    ]);
    mockHost.calls = [];
    expect(await run('dsl_set_instrument_sampler', { track: IDS.lead, name: 'X', zones: [{ samplePath: '/a', rootKey: 60, minKey: 70, maxKey: 60 }] })).toMatchObject({ success: false });
    expect(await run('dsl_set_instrument_sampler', { track: IDS.lead, name: 'X', zones: [zones[1], zones[0]] })).toMatchObject({ success: false });
    expect(await run('dsl_set_instrument_sampler', { track: IDS.drums, name: 'X', zones })).toMatchObject({ success: false, error: 'track_not_owned' });
    expect(mockHost.calls).toEqual([]);
  });
});
