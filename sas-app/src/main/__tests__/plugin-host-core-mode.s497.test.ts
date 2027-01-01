/**
 * @jest-environment node
 *
 * S-497 (L5 S5, doc 12 §2.4, §2.6, §8/§8.1; r2 after mgmt's red team): the panel host on projects of the engine
 * core, through `pluginHost:invoke` and `invokePluginHostMethod` (the harness of ipc-plugin-host.test.ts: captured
 * ipcMain handlers, a mock legacy host) over the fake core (recorded wire shapes, core-s5-fake-host.ts).
 *
 *   - legacy pin: with no core project open every method runs the host's legacy body, exactly as before;
 *   - reads come from the document (scenes, musical context, the panel's tracks by `app.owner`, any track's info);
 *   - writes are intents with the actor `plugin:<id>` (an agent's inside a `ui.*` command) through the registry's S4
 *     core tools; every write handler refuses a track the panel does not own and sends nothing;
 *   - fader ticks are coalesced to the latest value and a drag is ONE D26 gesture, under the core's join limits;
 *   - `writeMidiClip` keeps the legacy panel contract (round/clamp, trim to the scene, the meter gate);
 *   - meters answer quietly; panel data reads answer "nothing stored" without S6; writes refuse during a close,
 *     on a read-only document, and when the project changed while the call queued;
 *   - every unsupported method is refused with NOT_IMPLEMENTED before any body runs (S-577: writeAudioClip is routed).
 * The legacy engine and the music DB's project rows are never touched on a core project.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const ipcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

jest.mock('electron', () => ({
  ipcMain: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle: jest.fn().mockImplementation((...ipcArgs: any[]) => {
      ipcHandlers[ipcArgs[0] as string] = ipcArgs[1] as (...args: unknown[]) => Promise<unknown>;
    }),
  },
}));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(() => null),
    resolveBoundProject: jest.fn(() => null),
  },
}));
const mockSound = { can: false, probe: false };
jest.mock('../../audio-engine/sound-activity', () => ({
  canAnythingSound: jest.fn(() => mockSound.can),
  takeQuietProbe: jest.fn(() => mockSound.probe),
  noteObservedLevels: jest.fn(),
}));

const LEGACY = 'legacy ran';
const legacy = (): MockFn => (jest.fn() as MockFn).mockResolvedValue(LEGACY);
let hostScene: string | null = null;
const mockHost: Record<string, unknown> = {
  _setActiveSceneId: jest.fn() as MockFn,
  _setProjectId: jest.fn() as MockFn,
  _assertSceneMeterSupported: (jest.fn() as MockFn).mockResolvedValue(undefined),
  getActiveSceneId: jest.fn() as MockFn,
  getSceneList: legacy(),
  getPluginTracks: legacy(),
  setTrackVolume: legacy(),
  setTrackMute: legacy(),
  loadSynthPlugin: legacy(),
  getTrackFreezeState: legacy(),
  getValidRoles: legacy(),
  setSceneData: legacy(),
  writeAudioClip: legacy(),
  getTrackLevels: legacy(),
};
const mockRegistryGet = jest.fn().mockReturnValue({ host: mockHost }) as MockFn;

jest.mock('../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: jest.fn().mockReturnValue({
      get: (...args: unknown[]) => mockRegistryGet(...args),
      notifySceneChanged: (jest.fn() as MockFn).mockResolvedValue(undefined),
    }),
  },
}));
jest.mock('../services/plugin-host-impl', () => ({ PluginHostImpl: jest.fn() }));

import { captureCoreGenerationGuard, runInCoreGenerationGuard } from '../services/core-generation-guard';
import { _setCoreHostingEngineForTests } from '../services/core-plugin-hosting';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { registerPluginHostHandlers, cleanupPluginHostSubscriptions, invokePluginHostMethod, SYNC_METHODS } from '../ipc-plugin-host';
import { CORE_SKILL_SYNC_METHODS } from '../services/core-skill-host';
import { ToolRegistry } from '../services/tool-registry';
import { IntentLog } from '../services/intent-log';
import * as recordingStore from '../services/core-recording-store';
import { RunRecorder } from '../services/run-recorder';
import { runInExecuteContext } from '../services/execute-context';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { PLUGIN_ERROR_IPC_KEY } from '../../shared/plugin-error-ipc';
import { PluginError } from '../../shared/types/plugin-sdk.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { coreState, installFakeCore, uninstallFakeCore } from '../services/__tests__/fixtures/core-s4-fake-core';
import { FakeHostCore } from '../services/__tests__/fixtures/core-s5-fake-host';
import { IDS } from '../services/__tests__/fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../services/core-document-runtime';
import { findCoreTrack } from '../services/core-document';
import { setCoreProjectClosing, setCoreProjectOpening, setCurrentCoreProject, updateCurrentCoreProject } from '../services/core-project-state';
import { noteObservedLevels } from '../../audio-engine/sound-activity';
import { _setCoreMeterEngineForTests, NOT_OWNED_REASON, SILENT_DB } from '../services/core-host-methods';
import { _faderLaneCountForTests, _resetFaderCoalescerForTests, FADER_GESTURE_IDLE_MS } from '../services/core-fader-coalescer';
import { makeCoreIntentClient, _setCoreIntentClientForTests } from '../services/core-intents';
import { registerCorePanelDataPort, type CorePanelDataPort } from '../services/core-panel-data-port';
import { __resetProjectTransitionGuardForTesting, runExclusiveProjectTransition } from '../services/project-transition-guard';
import { dbToSlider, sliderToDb } from '../../shared/utils/volume-conversion';

const invoke = (pluginId: string, method: string, args: unknown[], scene: string | null = IDS.verse): Promise<unknown> =>
  ipcHandlers['pluginHost:invoke']({}, pluginId, method, args, scene);

type ErrorPayload = { code: string; message: string; details?: Record<string, unknown> };
function errorOf(v: unknown): ErrorPayload {
  const e = (v as { [PLUGIN_ERROR_IPC_KEY]?: ErrorPayload })[PLUGIN_ERROR_IPC_KEY];
  if (!e) throw new Error(`expected a PluginError envelope, got ${JSON.stringify(v)}`);
  return e;
}

/** S4 tools stand-ins: on a core project the registry runs their CORE handlers; these legacy bodies must never run. */
const TOOLS = ['dsl_track_mute', 'dsl_track_solo', 'dsl_track_volume', 'dsl_track_pan', 'dsl_track_rename', 'dsl_track_delete', 'midi_write_notes', 'midi_read_notes'];
let toolHandlers: MockFn[] = [];
function stubTool(name: string): ToolDefinition {
  const handler = (jest.fn() as MockFn).mockResolvedValue({ success: true, action: name, message: 'legacy tool ran' } satisfies OperationResult);
  toolHandlers.push(handler);
  return {
    name,
    description: `${name} (test)`,
    inputSchema: {
      type: 'object',
      properties: {
        trackId: { type: 'string' },
        track: { type: 'string' },
        mute: { type: 'boolean' },
        solo: { type: 'boolean' },
        volume: { type: 'number' },
        pan: { type: 'number' },
        name: { type: 'string' },
        notes: { type: 'array' },
        bars: { type: 'number' },
      },
      required: [],
    },
    handler,
  } as unknown as ToolDefinition;
}

let fake: FakeHostCore;
let clock = 1_000_000;

function doc(): NonNullable<ReturnType<typeof activeCoreDocument>>['doc'] {
  const a = activeCoreDocument();
  if (!a) throw new Error('no core document');
  return a.doc;
}

function legacyCalls(): number {
  return Object.entries(mockHost)
    .filter(([k]) => !k.startsWith('_') && k !== 'getActiveSceneId')
    .reduce((n, [, f]) => n + (f as MockFn).mock.calls.length, 0);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

async function waitFor(cond: () => boolean): Promise<void> {
  const until = Date.now() + 2000;
  while (!cond() && Date.now() < until) await new Promise((r) => setTimeout(r, 2));
  if (!cond()) throw new Error('condition never held');
}

/** A deferred: a call that holds the plugin's chain until released. */
function blocker(): { promise: Promise<string>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<string>((r) => {
    release = (): void => r('released');
  });
  return { promise, release };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  cleanupPluginHostSubscriptions();
  mockRegistryGet.mockReturnValue({ host: mockHost });
  hostScene = null;
  (mockHost._setActiveSceneId as MockFn).mockImplementation((id: unknown) => {
    hostScene = typeof id === 'string' ? id : null;
  });
  (mockHost.getActiveSceneId as MockFn).mockImplementation(() => hostScene);
  (mockHost._assertSceneMeterSupported as MockFn).mockResolvedValue(undefined);
  (mockHost.getValidRoles as MockFn).mockResolvedValue(LEGACY);
  clock = 1_000_000;
  _resetFaderCoalescerForTests(() => clock);
  mockSound.can = true;
  mockSound.probe = false;
  IntentLog.resetForTests();
  RunRecorder.resetForTests({ rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s497-runs-')) });
  const registry = ToolRegistry.getInstance();
  registry.clear();
  toolHandlers = [];
  for (const t of TOOLS) registry.register(stubTool(t));
  registerPluginHostHandlers(() => ({ webContents: { send: jest.fn() } }) as unknown as import('electron').BrowserWindow);
});

afterEach(() => {
  uninstallFakeCore();
  setCoreProjectClosing(false);
  setCoreProjectOpening(false);
  _setCoreMeterEngineForTests(null);
  _resetFaderCoalescerForTests(null);
  registerCorePanelDataPort(null);
  ToolRegistry.getInstance().clear();
  jest.restoreAllMocks();
});

function openCore(): FakeHostCore {
  fake = new FakeHostCore();
  installFakeCore(fake);
  return fake;
}

describe('legacy pin: no core project open', () => {
  it('every method runs the host\'s legacy body, routed or not, on both invoke paths', async () => {
    await expect(invoke('sas-bass', 'getSceneList', [])).resolves.toBe(LEGACY);
    await expect(invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.5])).resolves.toBe(LEGACY);
    await expect(invoke('sas-synth', 'loadSynthPlugin', [IDS.lead])).resolves.toBe(LEGACY);
    await expect(invoke('sas-drum', 'setSceneData', [IDS.verse, 'k', 1])).resolves.toBe(LEGACY);
    await expect(invoke('sas-synth', 'writeAudioClip', [IDS.lead, '/x.wav'])).resolves.toBe(LEGACY);
    await expect(invokePluginHostMethod('sas-bass', 'setTrackMute', [IDS.bass, true], IDS.verse)).resolves.toBe(LEGACY);
    expect(mockHost.setTrackVolume as MockFn).toHaveBeenCalledWith(IDS.bass, 0.5);
    expect(toolHandlers.every((h) => h.mock.calls.length === 0)).toBe(true);
  });

  it('a panel that asks once more while its project closes is told that none is open, and nothing is logged', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const read = mockHost.getPluginTracks as MockFn;
    for (const error of [
      new LegacyDatabaseRetiredError('rows'), new PluginError('NO_PROJECT', 'No project bound'), new Error('NO_PROJECT: No project is open'),
      new PluginError('NO_ACTIVE_SCENE', 'No project is bound. Cannot access plugin data.'),
    ]) {
      read.mockRejectedValueOnce(error);
      expect(errorOf(await invoke('sas-bass', 'getPluginTracks', []))).toMatchObject({ code: 'NO_PROJECT', message: 'No project is open.' });
    }
    expect(warn).not.toHaveBeenCalled();
    // Every other failure keeps its own words and its line in the log.
    read.mockRejectedValueOnce(new PluginError('NO_ACTIVE_SCENE', 'No active scene selected.'));
    expect(errorOf(await invoke('sas-bass', 'getPluginTracks', []))).toMatchObject({ code: 'NO_ACTIVE_SCENE' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('M4/M5: dispatchUserMethod is reached only through dispatchHostMethod (no invoke path bypasses the core route)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'ipc-plugin-host.ts'), 'utf8');
    const calls = [...src.matchAll(/dispatchUserMethod\(/g)].length;
    // one definition + the one call inside dispatchHostMethod
    expect(calls).toBe(2);
    expect(src).toMatch(/function dispatchHostMethod[\s\S]*?return dispatchUserMethod\(host, method, args\);\n\}/);
  });
});

describe('reads come from the document', () => {
  it('scenes, scene names and keys, the musical context', async () => {
    openCore();
    await expect(invoke('sas-bass', 'getSceneList', [])).resolves.toEqual([
      { id: IDS.verse, name: IDS.verse, isMuted: false },
      { id: IDS.chorus, name: IDS.chorus, isMuted: false },
      { id: IDS.transition, name: IDS.transition, isMuted: false },
    ]);
    await expect(invoke('sas-bass', 'getSceneName', [IDS.chorus])).resolves.toBe('Chorus');
    await expect(invoke('sas-bass', 'getSceneKey', [IDS.chorus])).resolves.toEqual({ key: 'D', mode: 'major' });
    await expect(invoke('sas-bass', 'getSceneKey', [IDS.transition])).resolves.toBeNull();
    const ctx = (await invoke('sas-bass', 'getMusicalContext', [])) as Record<string, unknown>;
    expect(ctx).toEqual(expect.objectContaining({ key: 'C', mode: 'major', bpm: 120, bars: 4, timeSignature: '4/4', genre: null, contractPrompt: null }));
    expect(ctx.chordProgression).toEqual([
      { symbol: 'C', startQn: 0, endQn: 4 },
      { symbol: 'F', startQn: 4, endQn: 8 },
      { symbol: 'G', startQn: 8, endQn: 16 },
    ]);
    const chorus = (await invoke('sas-bass', 'getMusicalContext', [], IDS.chorus)) as Record<string, unknown>;
    expect(chorus).toEqual(expect.objectContaining({ key: 'D', mode: 'major', bars: 8, timeSignature: '3/4' }));
    await expect(invoke('sas-bass', 'getProjectId', [])).resolves.toMatch(/^core:/);
    expect(legacyCalls()).toBe(0);
  });

  it('a panel lists only the tracks it owns in its scene; it may READ any track of the document', async () => {
    openCore();
    await expect(invoke('sas-bass', 'getPluginTracks', [])).resolves.toEqual([
      // #619: the fixture's Bass is a converted track (TAL-BassLine-101 at chain[0], no app record): its handle names it
      { id: IDS.bass, name: 'Bass', dbId: IDS.bass, role: 'bass', instrumentPluginId: 'VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b', instrumentName: 'TAL-BassLine-101' },
      { id: IDS.drums, name: 'Drums', dbId: IDS.drums, role: 'drums' },
    ]);
    await expect(invoke('sas-bass', 'adoptSceneTracks', [])).resolves.toHaveLength(2);
    await expect(invoke('sas-drum', 'getPluginTracks', [])).resolves.toEqual([]);
    await expect(invoke('sas-bass', 'getPluginTracks', [], IDS.chorus)).resolves.toEqual([]);
    // another panel's track, and an unowned one: readable
    const info = (await invoke('sas-synth', 'getTrackInfo', [IDS.bass])) as Record<string, unknown>;
    expect(info).toEqual(expect.objectContaining({ id: IDS.bass, muted: false, soloed: false, volume: dbToSlider(-6), pan: 0, hasMidi: true, hasAudio: false }));
    expect(info.plugins).toEqual([{ index: 0, name: 'VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b', type: 'VST3', enabled: true }]);
    await expect(invoke('sas-drum', 'getTrackPlugins', [IDS.chorusPad], IDS.chorus)).resolves.toEqual([]);
    await expect(invoke('sas-synth', 'getTrackPlugins', [IDS.lead])).resolves.toEqual([
      { index: 0, name: 'VST3-Surge XT-9f8e7d6c-1a2b3c4d', type: 'VST3', enabled: true, role: 'unknown' },
      { index: 1, name: 'reverb', type: 'Internal', enabled: true, role: 'other' },
      { index: 2, name: 'delay', type: 'Internal', enabled: true, role: 'other' },
      { index: 3, name: 'reverb', type: 'Internal', enabled: false, role: 'other' },
    ]);
    expect(errorOf(await invoke('sas-synth', 'getTrackInfo', ['not-a-track'])).code).toBe('TRACK_NOT_FOUND');
    await expect(invoke('sas-bass', 'isAnySoloActive', [])).resolves.toBe(false);
    const midi = (await invoke('sas-bass', 'readMidiNotes', [IDS.bass])) as { clips: Array<{ notes: unknown[]; endTime: number }> };
    expect(midi.clips[0]?.notes).toEqual([
      { pitch: 36, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
      { pitch: 43, startBeat: 2, durationBeats: 1, velocity: 90, channel: 0 },
    ]);
    expect(midi.clips[0]?.endTime).toBe(8); // 4 bars of 4/4 at 120 bpm
    expect(legacyCalls()).toBe(0);
  });

  it('distinguishes two instances of the same effect by slot and enabled state', async () => {
    fake = new FakeHostCore();
    const decks = fake.project.decks as Array<{ scenes: Array<{ tracks: Array<{ id: string; chain: Array<{ enabled: boolean }> }> }> }>;
    const lead = decks.flatMap(d => d.scenes).flatMap(scene => scene.tracks).find(t => t.id === IDS.lead);
    if (!lead?.chain[3]) throw new Error('missing lead effect');
    lead.chain[1].enabled = false;
    lead.chain[3].enabled = true;
    installFakeCore(fake);
    const chain = await invoke('sas-synth', 'getTrackPlugins', [IDS.lead]) as Array<{ enabled: boolean }>;
    expect(chain.map(slot => slot.enabled)).toEqual([true, false, true, true]);
    expect(chain[3]).toMatchObject({ index: 3, name: 'reverb', type: 'Internal' });
  });

  it('M4: the agent entry point (invokePluginHostMethod) takes the core route too', async () => {
    openCore();
    await expect(invokePluginHostMethod('sas-bass', 'getPluginTracks', [], IDS.verse)).resolves.toHaveLength(2);
    await invokePluginHostMethod('sas-bass', 'setTrackMute', [IDS.bass, true], IDS.verse);
    expect(fake.submits().at(-1)).toEqual(expect.objectContaining({ command: 'mix.setMute', actor: 'plugin:sas-bass' }));
    expect(legacyCalls()).toBe(0);
  });
});

describe('writes are intents with the panel as the actor', () => {
  it('M3: every write handler refuses a track the panel does not own (NOT_OWNED, the B4 reason) and sends nothing', async () => {
    openCore();
    const writes: Array<[string, unknown[]]> = [
      ['setTrackMute', [IDS.bass, true]],
      ['setTrackSolo', [IDS.bass, true]],
      ['setTrackVolume', [IDS.bass, 0.5]],
      ['setTrackPan', [IDS.bass, 0.5]],
      ['setTrackName', [IDS.bass, 'X']],
      ['deleteTrack', [IDS.bass]],
      ['writeMidiClip', [IDS.bass, { startTime: 0, endTime: 8, tempo: 120, notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 }] }]],
      ['clearMidi', [IDS.bass]],
    ];
    for (const [m, a] of writes) {
      const e = errorOf(await invoke('sas-synth', m, a));
      expect([m, e.code]).toEqual([m, 'NOT_OWNED']);
      expect(e.message).toContain(NOT_OWNED_REASON);
      expect(e.details?.reason).toBe('NOT_OWNED');
    }
    // an unowned track (the chorus Pad) is read-only to every panel
    expect(errorOf(await invoke('sas-bass', 'setTrackMute', [IDS.chorusPad, true], IDS.chorus)).code).toBe('NOT_OWNED');
    expect(fake.submits()).toEqual([]);
  });

  it('mute and solo: one intent each through the S4 core tool, actor plugin:<id>, one undo step each (M7)', async () => {
    openCore();
    await expect(invoke('sas-bass', 'setTrackMute', [IDS.bass, true])).resolves.toBeUndefined();
    await expect(invoke('sas-bass', 'setTrackSolo', [IDS.drums, true])).resolves.toBeUndefined();
    const [mute, solo] = fake.submits();
    expect(mute).toEqual(expect.objectContaining({ command: 'mix.setMute', params: { strip: IDS.bass, muted: true }, actor: 'plugin:sas-bass' }));
    expect(solo).toEqual(expect.objectContaining({ command: 'mix.setSolo', params: { strip: IDS.drums, soloed: true }, actor: 'plugin:sas-bass' }));
    expect(String(mute?.group)).toMatch(/^plan:call-/);
    expect(mute?.group).not.toBe(solo?.group);
    expect(findCoreTrack(doc().project, IDS.bass)?.track.muted).toBe(true);
    expect(findCoreTrack(doc().project, IDS.drums)?.track.soloed).toBe(true);
    await expect(invoke('sas-bass', 'isAnySoloActive', [])).resolves.toBe(true);
    expect(toolHandlers.every((h) => h.mock.calls.length === 0)).toBe(true);
    expect(legacyCalls()).toBe(0);
  });

  it('N2: a toggle that is not a boolean is refused, never read as "off"', async () => {
    openCore();
    expect(errorOf(await invoke('sas-bass', 'setTrackMute', [IDS.bass, 1])).code).toBe('VALIDATION_ERROR');
    expect(errorOf(await invoke('sas-bass', 'setTrackSolo', [IDS.bass, 'yes'])).code).toBe('VALIDATION_ERROR');
    expect(fake.submits()).toEqual([]);
  });

  it('M6/S8: inside an agent\'s ui.* command the write carries the agent\'s actor', async () => {
    openCore();
    const agent = { participantId: 'agent:run-7', kind: 'agent' as const, surface: 'http' as const, verified: true, runId: 'run-7' };
    await runInExecuteContext({ provenance: 'agent', actor: agent, intentId: 'int_ui_1', viaUi: true }, () =>
      invokePluginHostMethod('sas-bass', 'setTrackMute', [IDS.bass, true], IDS.verse)
    );
    expect(fake.submits().at(-1)?.actor).toBe('agent:run-7');
  });

  it('a read-only document refuses the write up front; reads still answer', async () => {
    fake = new FakeHostCore();
    installFakeCore(fake, { readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' });
    const e = errorOf(await invoke('sas-bass', 'setTrackMute', [IDS.bass, true]));
    expect(e.details?.reason).toBe('read_only_project');
    expect(fake.submits()).toEqual([]);
    await expect(invoke('sas-bass', 'getPluginTracks', [])).resolves.toHaveLength(2);
  });

  it('rename, delete and clear go through their core tools', async () => {
    openCore();
    await invoke('sas-bass', 'setTrackName', [IDS.bass, 'Sub']);
    expect(findCoreTrack(doc().project, IDS.bass)?.track.name).toBe('Sub');
    await invoke('sas-bass', 'clearMidi', [IDS.bass]);
    expect(fake.clips.get(IDS.clipBass)).toEqual([]);
    await invoke('sas-bass', 'deleteTrack', [IDS.drums]);
    expect(findCoreTrack(doc().project, IDS.drums)).toBeNull();
    expect(toolHandlers.every((h) => h.mock.calls.length === 0)).toBe(true);
  });
});

describe('writeMidiClip keeps the legacy panel contract (S6)', () => {
  it('rounds and clamps pitch and velocity, drops notes past the scene and cuts the ones that run over', async () => {
    openCore();
    const wrote = await invoke('sas-bass', 'writeMidiClip', [
      IDS.bass,
      {
        startTime: 0,
        endTime: 16,
        tempo: 120,
        notes: [
          { pitch: 60.6, startBeat: 0, durationBeats: 1, velocity: 87.3 }, // humanised
          { pitch: 200, startBeat: 1, durationBeats: 1, velocity: 0 }, // clamped to 127 / 1
          { pitch: 62, startBeat: 15, durationBeats: 4, velocity: 90 }, // runs past beat 16: cut
          { pitch: 64, startBeat: 20, durationBeats: 1, velocity: 90 }, // starts past the 4-bar scene: dropped
          { pitch: 65, startBeat: 2, durationBeats: 0, velocity: 90 }, // no length: dropped
        ],
      },
    ]);
    expect(wrote).toEqual({ notesInserted: 3, bars: 4 });
    expect(fake.clips.get(IDS.clipBass)).toEqual([
      { start: 0, dur: 48_000, pitch: 61, vel: 87 },
      { start: 48_000, dur: 48_000, pitch: 127, vel: 1 },
      { start: 720_000, dur: 48_000, pitch: 62, vel: 90 },
    ]);
    expect(fake.submits().at(-1)).toEqual(expect.objectContaining({ command: 'clip.editNotes', actor: 'plugin:sas-bass' }));
  });

  it('the meter gate runs first (a plugin that does not declare the scene\'s meter is refused); an empty clip is INVALID_MIDI', async () => {
    openCore();
    (mockHost._assertSceneMeterSupported as MockFn).mockRejectedValueOnce(new PluginError('TIME_SIGNATURE_UNSUPPORTED', 'this scene is in 3/4'));
    const e = errorOf(await invoke('sas-bass', 'writeMidiClip', [IDS.bass, { startTime: 0, endTime: 1, tempo: 120, notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 }] }]));
    expect(e.code).toBe('TIME_SIGNATURE_UNSUPPORTED');
    expect(mockHost._assertSceneMeterSupported as MockFn).toHaveBeenCalledWith(IDS.verse);
    expect(errorOf(await invoke('sas-bass', 'writeMidiClip', [IDS.bass, { startTime: 0, endTime: 1, tempo: 120, notes: [] }])).code).toBe('INVALID_MIDI');
    expect(errorOf(await invoke('sas-bass', 'writeMidiClip', [IDS.bass, { notes: [{ pitch: 60, startBeat: 99, durationBeats: 1, velocity: 9 }] }])).code).toBe('INVALID_MIDI');
    expect(fake.submits()).toEqual([]);
  });
});

describe('fader drags (S7): coalesced ticks, one D26 gesture per drag, under the core\'s join limits', () => {
  it('a burst of ticks sends only the latest value; every caller gets the answer', async () => {
    openCore();
    const ticks = [0.5, 0.6, 0.7, 0.8, 0.9].map((v) => invoke('sas-bass', 'setTrackVolume', [IDS.bass, v]));
    await expect(Promise.all(ticks)).resolves.toEqual([undefined, undefined, undefined, undefined, undefined]);
    const sent = fake.submits().filter((s) => s.command === 'mix.setLevel');
    expect(sent).toHaveLength(1);
    expect((sent[0]?.params as { levelDb: number }).levelDb).toBeCloseTo(sliderToDb(0.9), 5);
  });

  it('one drag is one undo step; a drag after an idle gap is a new gesture and undoes on its own', async () => {
    openCore();
    // drag 1: three ticks 400 ms apart (the core's clock moves with them: every entry within its 1.5 s window)
    for (const v of [0.5, 0.6, 0.7]) {
      await invoke('sas-bass', 'setTrackVolume', [IDS.bass, v]);
      clock += 400;
      fake.now += 400;
    }
    // the hand lets go; the next drag starts after more than the idle gap
    clock += FADER_GESTURE_IDLE_MS + 500;
    fake.now += FADER_GESTURE_IDLE_MS + 500;
    for (const v of [0.2, 0.3]) {
      await invoke('sas-bass', 'setTrackVolume', [IDS.bass, v]);
      clock += 400;
      fake.now += 400;
    }
    const groups = fake.groups();
    expect(groups).toHaveLength(5);
    expect(new Set(groups.slice(0, 3)).size).toBe(1);
    expect(new Set(groups.slice(3)).size).toBe(1);
    expect(groups[0]).not.toBe(groups[3]);
    expect(String(groups[0])).toMatch(new RegExp(`^ui:vol:${IDS.bass}:`));
    const undo2 = await fake.coreIntentStep(true, { actor: 'app' });
    expect((undo2.data as { steps?: number[] }).steps).toHaveLength(2);
    const undo1 = await fake.coreIntentStep(true, { actor: 'app' });
    expect((undo1.data as { steps?: number[] }).steps).toHaveLength(3);
    // a pan drag is its own gesture
    await invoke('sas-bass', 'setTrackPan', [IDS.drums, 0.25]);
    expect(String(fake.groups().at(-1))).toMatch(new RegExp(`^ui:pan:${IDS.drums}:`));
  });

  it('a drag the core splits (a gap past its 1.5 s window) stays the same gesture token; the core forms the steps', async () => {
    openCore();
    await invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.5]);
    clock += 900; // inside the host's idle gap: the same drag
    fake.now += 1_600; // but past the core's join window: the core starts a new step
    await invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.6]);
    const [a, b] = fake.groups();
    expect(a).toBe(b);
    const undo = await fake.coreIntentStep(true, { actor: 'app' });
    expect(undo.data as { steps?: number[] }).not.toHaveProperty('steps');
  });

  it('a fader tick on a track the panel does not own is refused to every caller', async () => {
    openCore();
    const e = await Promise.all([invoke('sas-synth', 'setTrackVolume', [IDS.bass, 0.4]), invoke('sas-synth', 'setTrackVolume', [IDS.bass, 0.5])]);
    expect(e.map((x) => errorOf(x).code)).toEqual(['NOT_OWNED', 'NOT_OWNED']);
  });
});

describe('meters answer quietly (S2)', () => {
  it('the core\'s levels for the panel\'s tracks; silence when the core does not answer; never a refusal or a log line', async () => {
    openCore();
    const warn = console.warn as unknown as MockFn;
    warn.mockClear();
    _setCoreMeterEngineForTests(async () => ({
      getAllTrackLevels: async () => ({ ok: true, data: { tracks: [{ trackId: IDS.bass, peakDb: -12, clipped: false }, { trackId: IDS.lead, peakDb: -3, clipped: true }] } }),
    }));
    await expect(invoke('sas-bass', 'getTrackLevels', [])).resolves.toEqual([
      { trackId: IDS.bass, peakDb: -12, clipped: false },
      { trackId: IDS.drums, peakDb: SILENT_DB, clipped: false },
    ]);
    expect(noteObservedLevels).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ peakDb: -12 })])); // a level seen keeps the meters reading
    _setCoreMeterEngineForTests(async () => ({ getAllTrackLevels: async () => ({ ok: false, error: 'METHOD_NOT_FOUND' }) }));
    for (let i = 0; i < 30; i++) {
      await expect(invoke('sas-bass', 'getTrackLevels', [])).resolves.toEqual([
        { trackId: IDS.bass, peakDb: SILENT_DB, clipped: false },
        { trackId: IDS.drums, peakDb: SILENT_DB, clipped: false },
      ]);
    }
    _setCoreMeterEngineForTests(null); // the shared engine (mocked here to throw)
    await expect(invoke('sas-synth', 'getTrackLevels', [])).resolves.toHaveLength(2);
    await expect(invoke('sas-drum', 'getTrackLevels', [])).resolves.toEqual([]);
    await expect(invoke('sas-bass', 'getPanelBusLevels', [IDS.verse])).resolves.toEqual({ leftDb: SILENT_DB, rightDb: SILENT_DB, clipped: false });
    expect(warn).not.toHaveBeenCalled();
    expect(legacyCalls()).toBe(0);
  });

  it('a polled refusal is logged once per 10 s, not per poll', async () => {
    openCore();
    const warn = console.warn as unknown as MockFn;
    warn.mockClear();
    for (let i = 0; i < 20; i++) await invoke('sas-poll', 'getTrackFreezeState', [IDS.lead]);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('sas-poll.getTrackFreezeState'))).toHaveLength(1);
  });
});

describe('panel data goes to the S6 port', () => {
  function stubPort(): CorePanelDataPort & { [k in 'get' | 'getAll' | 'set' | 'delete']: MockFn } {
    const port = {
      get: (jest.fn() as MockFn).mockResolvedValue({ pattern: [1, 0] }),
      getAll: (jest.fn() as MockFn).mockResolvedValue({ a: 1 }),
      set: (jest.fn() as MockFn).mockResolvedValue(undefined),
      delete: (jest.fn() as MockFn).mockResolvedValue(undefined),
    };
    registerCorePanelDataPort(port);
    return port;
  }

  it('S3: without S6\'s storage reads answer "nothing stored" and writes refuse (deferred to S6)', async () => {
    openCore();
    await expect(invoke('sas-drum', 'getSceneData', [IDS.verse, 'pattern'])).resolves.toBeNull();
    await expect(invoke('sas-drum', 'getAllSceneData', [IDS.verse])).resolves.toEqual({});
    await expect(invoke('sas-drum', 'getProjectData', ['kit'])).resolves.toBeNull();
    const e = errorOf(await invoke('sas-drum', 'setSceneData', [IDS.verse, 'pattern', [1]]));
    expect(e.code).toBe('NOT_IMPLEMENTED');
    expect(e.message).toMatch(/S6/);
    expect(legacyCalls()).toBe(0);
  });

  it('reads and writes reach the port with the panel, its actor and the project ref; each write is an intent of the core project', async () => {
    openCore();
    const port = stubPort();
    await expect(invoke('sas-drum', 'getSceneData', [IDS.verse, 'pattern'])).resolves.toEqual({ pattern: [1, 0] });
    await invoke('sas-drum', 'setSceneData', [IDS.verse, 'pattern', [1, 1]]);
    expect(port.set).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'sas-drum', actor: 'plugin:sas-drum', projectRef: coreState().id }),
      { kind: 'scene', sceneId: IDS.verse },
      'pattern',
      [1, 1]
    );
    await invoke('sas-drum', 'setProjectData', ['kit', 'tr808']);
    expect(port.set).toHaveBeenLastCalledWith(expect.anything(), { kind: 'project' }, 'kit', 'tr808');
    await invoke('sas-drum', 'deleteSceneData', [IDS.verse, 'pattern']);
    expect(port.delete).toHaveBeenCalledTimes(1);
    await expect(invoke('sas-drum', 'getAllSceneData', [IDS.verse])).resolves.toEqual({ a: 1 });
    expect(fake.submits()).toEqual([]);
    const logged = IntentLog.getInstance().query({ coreProjectRef: coreState().id }).filter((r) => r.tool.startsWith('pluginHost:sas-drum.'));
    expect(logged.map((r) => [r.tool, r.status])).toEqual([
      ['pluginHost:sas-drum.setSceneData', 'applied'],
      ['pluginHost:sas-drum.setProjectData', 'applied'],
      ['pluginHost:sas-drum.deleteSceneData', 'applied'],
    ]);
  });

  it('S8: inside an agent\'s ui.* command a data write carries the agent\'s actor and opens no intent of its own', async () => {
    openCore();
    const port = stubPort();
    const agent = { participantId: 'agent:run-9', kind: 'agent' as const, surface: 'http' as const, verified: true, runId: 'run-9' };
    await runInExecuteContext({ provenance: 'agent', actor: agent, intentId: 'int_ui_2', viaUi: true }, () =>
      invokePluginHostMethod('sas-drum', 'setSceneData', [IDS.verse, 'k', 2], IDS.verse)
    );
    expect(port.set).toHaveBeenCalledWith(expect.objectContaining({ actor: 'agent:run-9' }), expect.anything(), 'k', 2);
    expect(IntentLog.getInstance().query({ coreProjectRef: coreState().id }).filter((r) => r.tool.startsWith('pluginHost:'))).toEqual([]);
  });

  it('the close barrier refuses every data write (reads still answer); nothing reaches the port', async () => {
    openCore();
    const port = stubPort();
    setCoreProjectClosing(true);
    const e = errorOf(await invoke('sas-drum', 'setSceneData', [IDS.verse, 'pattern', [1]]));
    expect(e.code).toBe('NO_PROJECT');
    expect(e.details?.reason).toBe('PROJECT_CLOSING');
    expect(errorOf(await invoke('sas-drum', 'setProjectData', ['kit', 'x'])).details?.reason).toBe('PROJECT_CLOSING');
    expect(port.set).not.toHaveBeenCalled();
    await expect(invoke('sas-drum', 'getSceneData', [IDS.verse, 'pattern'])).resolves.toEqual({ pattern: [1, 0] });
  });

  it('a read-only document, and a scene of another project, are refused', async () => {
    openCore();
    const port = stubPort();
    expect(errorOf(await invoke('sas-drum', 'setSceneData', ['99999999-9999-4999-8999-999999999999', 'k', 1])).details?.reason).toBe('SCENE_NOT_IN_PROJECT');
    updateCurrentCoreProject({ readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' });
    expect(errorOf(await invoke('sas-drum', 'setSceneData', [IDS.verse, 'k', 1])).details?.reason).toBe('READ_ONLY');
    expect(port.set).not.toHaveBeenCalled();
  });

  it('Trial 1 r3: the bus sidechain and motion READS answer "never touched" defaults (S-573: their writes are routed)', async () => {
    openCore();
    await expect(invoke('sas-drum', 'getPanelBusSidechain', [IDS.verse])).resolves.toEqual({
      engaged: false, amount: 0, presetId: 'classic', source: 'kicks', length: 'preset', kickTrackCount: 0, kickOnsetCount: 0,
    });
    await expect(invoke('sas-drum', 'getPanelBusMotion', [IDS.verse])).resolves.toEqual(expect.objectContaining({ engaged: false, amount: 0 }));
    // S-573: routed to the core (core-plugin-hosting.ts (6)): a bad call is the legacy VALIDATION_ERROR, and a panel with
    // no track in the scene has no bus to engage (the legacy ownership gate), before anything is sent
    expect(errorOf(await invoke('sas-drum', 'setPanelBusSidechain', [IDS.verse, { amount: 0.5 }])).code).toBe('VALIDATION_ERROR');
    expect(errorOf(await invoke('sas-drum', 'setPanelBusMotion', [IDS.verse, { amount: 0.5 }])).details?.reason).toBe('NO_PANEL_TRACKS');
  });

  it('Trial 1 r2: a READ of a scene the document does not hold answers nothing stored, and the port is never asked', async () => {
    openCore();
    const port = stubPort();
    const outgoing = '99999999-9999-4999-8999-999999999999'; // the legacy project's scene, read once at the switch
    await expect(invoke('sas-drum', 'getAllSceneData', [outgoing])).resolves.toEqual({});
    await expect(invoke('sas-drum', 'getSceneData', [outgoing, 'pattern'])).resolves.toBeNull();
    expect(port.getAll).not.toHaveBeenCalled();
    expect(port.get).not.toHaveBeenCalled();
    // a missing id is still a refusal; a write of that scene still refuses
    expect(errorOf(await invoke('sas-drum', 'getAllSceneData', [''])).details?.reason).toBe('SCENE_NOT_IN_PROJECT');
    expect(errorOf(await invoke('sas-drum', 'deleteSceneData', [outgoing, 'k'])).details?.reason).toBe('SCENE_NOT_IN_PROJECT');
  });
});

describe('the project a call started on (S1)', () => {
  it('rejects a queued Recorder Stop across a project switch but lets a fresh authorized Stop through', async () => {
    const previous = process.env.SAS_STORE_RECORDING;
    const hold = blocker();
    const stop = jest.spyOn(recordingStore, 'stopTakeForPanel').mockResolvedValue({
      ok: true, data: { finalChunkPath: 'synthetic.wav', chunkIndex: 0, durationMs: 120, sampleRate: 48000, channels: 1 },
    });
    process.env.SAS_STORE_RECORDING = '1';
    const capability = jest.fn();
    mockHost._assertCapability = capability;
    try {
      openCore();
      (mockHost.getValidRoles as MockFn).mockImplementationOnce(() => hold.promise);
      const first = invoke('sas-recorder', 'getValidRoles', []);
      await waitFor(() => (mockHost.getValidRoles as MockFn).mock.calls.length === 1);
      const queued = invoke('sas-recorder', 'stopTrackRecording', []);
      await flush();
      setCurrentCoreProject(coreState({ id: 'core:/synthetic/copy.sasproject' }));
      hold.release();
      await first;
      expect(errorOf(await queued).details?.reason).toBe('PROJECT_CHANGED_WHILE_WAITING');
      expect(stop).not.toHaveBeenCalled();
      await expect(invoke('sas-recorder', 'stopTrackRecording', [])).resolves.toMatchObject({ durationMs: 120 });
      expect(capability).toHaveBeenCalledWith('audioCapture');
      expect(stop).toHaveBeenCalledTimes(1);
      expect(fake.submits()).toEqual([]);
    } finally {
      hold.release();
      delete mockHost._assertCapability;
      if (previous === undefined) delete process.env.SAS_STORE_RECORDING;
      else process.env.SAS_STORE_RECORDING = previous;
    }
  });

  it('a write that queued behind the plugin\'s earlier call while another project opened is refused, never run', async () => {
    openCore();
    const port = stubPort2();
    const hold = blocker();
    (mockHost.getValidRoles as MockFn).mockImplementationOnce(() => hold.promise);
    const first = invoke('sas-drum', 'getValidRoles', []);
    await waitFor(() => (mockHost.getValidRoles as MockFn).mock.calls.length === 1); // the chain is held now
    const queuedData = invoke('sas-drum', 'setSceneData', [IDS.verse, 'k', 1]);
    const queuedRead = invoke('sas-drum', 'getSceneData', [IDS.verse, 'k']);
    await flush();
    // the re-identified copy: another project ref, the same scene and track uuids
    setCurrentCoreProject(coreState({ id: 'core:/Users/someone/Music/Signals and Sorcery/Song copy.sasproject' }));
    hold.release();
    await expect(first).resolves.toBe('released');
    expect(errorOf(await queuedData).details?.reason).toBe('PROJECT_CHANGED_WHILE_WAITING');
    expect(errorOf(await queuedRead).details?.reason).toBe('PROJECT_CHANGED_WHILE_WAITING');
    // the agent door re-checks too
    await expect(invokePluginHostMethod('sas-bass', 'setTrackMute', [IDS.bass, true], IDS.verse)).rejects.toBeTruthy();
    expect(port.set).not.toHaveBeenCalled();
    expect(fake.submits()).toEqual([]);
  });

  it('a call that queued on a core project never runs its legacy body after the switch to a legacy project', async () => {
    openCore();
    const hold = blocker();
    (mockHost.getValidRoles as MockFn).mockImplementationOnce(() => hold.promise);
    const first = invoke('sas-bass', 'getValidRoles', []);
    await waitFor(() => (mockHost.getValidRoles as MockFn).mock.calls.length === 1);
    const queued = invoke('sas-bass', 'getSceneList', []);
    await flush();
    setCurrentCoreProject(null); // a legacy project is open now
    hold.release();
    await first;
    expect(errorOf(await queued).details?.reason).toBe('PROJECT_CHANGED_WHILE_WAITING');
    expect(mockHost.getSceneList as MockFn).not.toHaveBeenCalled();
  });

  function stubPort2(): CorePanelDataPort & { set: MockFn } {
    const port = {
      get: (jest.fn() as MockFn).mockResolvedValue(null),
      getAll: (jest.fn() as MockFn).mockResolvedValue({}),
      set: (jest.fn() as MockFn).mockResolvedValue(undefined),
      delete: (jest.fn() as MockFn).mockResolvedValue(undefined),
    };
    registerCorePanelDataPort(port);
    return port;
  }
});

describe('unsupported methods are refused before any body runs', () => {
  it('S-577 (was B1/B2): writeAudioClip runs its CORE handler (core-sample-tracks.ts), never the legacy body', async () => {
    openCore();
    // a missing file is refused by the core handler before anything is sent (its full behaviour: core-sample-tracks.s577)
    const e = errorOf(await invoke('sas-synth', 'writeAudioClip', [IDS.lead2, '/tmp/s577-no-such-take.wav']));
    expect(e.code).toBe('FILE_NOT_FOUND');
    expect(mockHost.writeAudioClip as MockFn).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });

  it('plugin-hosting methods the core does not serve are refused; reads of unserved families too; as-is methods run', async () => {
    openCore();
    // Plugin hosting is routed now (core-plugin-hosting.ts; so are the FXP and managed presets); importSamples
    // imports into the project, a pack's install and the import wizard run as-is)
    const load = errorOf(await invoke('sas-synth', 'markRecordingChunkBoundary', []));
    expect(load.details).toEqual(expect.objectContaining({ reason: 'UNSUPPORTED_IN_CORE_PROJECT', family: 'recording' }));
    // S-578: a track's freeze is routed now (core-track-freeze.ts); J7/J8 routed the rest of the freeze-render family;
    // the recording family is still refused
    expect(errorOf(await invoke('sas-synth', 'startTrackRecording', [IDS.lead])).details?.family).toBe('recording');
    expect(mockHost.loadSynthPlugin as MockFn).not.toHaveBeenCalled();
    expect(mockHost.getTrackFreezeState as MockFn).not.toHaveBeenCalled();
    await expect(invoke('sas-synth', 'getValidRoles', [])).resolves.toBe(LEGACY);
  });

  it('M9: the refusal comes from the gate, before the plugin\'s chain (it never waits behind a running call)', async () => {
    openCore();
    const hold = blocker();
    (mockHost.getValidRoles as MockFn).mockImplementationOnce(() => hold.promise);
    const first = invoke('sas-synth', 'getValidRoles', []);
    expect(errorOf(await invoke('sas-synth', 'startTrackRecording', [IDS.lead])).code).toBe('NOT_IMPLEMENTED');
    hold.release();
    await first;
  });

  it('N5: while a core project is opening, a read that is not as-is is refused (no legacy body runs)', async () => {
    setCoreProjectOpening(true);
    const e = errorOf(await invoke('sas-bass', 'getSceneList', []));
    expect(e.details?.reason).toBe('PROJECT_STILL_LOADING');
    await expect(invoke('sas-bass', 'getValidRoles', [])).resolves.toBe(LEGACY);
    expect(mockHost.getSceneList as MockFn).not.toHaveBeenCalled();
  });
});

describe('r3: fader contexts, in-flight ticks, programmatic sets, intents (R1, R3, R4, R5)', () => {
  it('R1: a ui.* tick and a panel tick on one fader are two lanes: two actors, two gestures', async () => {
    openCore();
    const agent = { participantId: 'agent:run-3', kind: 'agent' as const, surface: 'http' as const, verified: true, runId: 'run-3' };
    const viaAgent = runInExecuteContext({ provenance: 'agent', actor: agent, intentId: 'int_ui_3', viaUi: true }, () => invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.4]));
    const viaPanel = invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.6]);
    await Promise.all([viaAgent, viaPanel]);
    const sent = fake.submits().filter((x) => x.command === 'mix.setLevel');
    expect(sent.map((x) => x.actor).sort()).toEqual(['agent:run-3', 'plugin:sas-bass']);
    expect(sent[0]?.group).not.toBe(sent[1]?.group);
  });

  it('R3: ticks during an in-flight send go out right after it; the final value lands and every caller resolves', async () => {
    openCore();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let held = 0;
    _setCoreIntentClientForTests(
      makeCoreIntentClient(async () => {
        if (held++ === 0) await gate;
        return fake;
      })
    );
    const first = invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.5]);
    await waitFor(() => held === 1); // the first send is in flight, held
    const second = invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.6]);
    const third = invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.7]);
    await flush();
    release();
    const timeout = new Promise((_r, rej) => setTimeout(() => rej(new Error('a caller never settled')), 2000));
    await expect(Promise.race([Promise.all([first, second, third]), timeout])).resolves.toEqual([undefined, undefined, undefined]);
    const sent = fake.submits().filter((x) => x.command === 'mix.setLevel');
    expect(sent).toHaveLength(2);
    expect((sent[1]?.params as { levelDb: number }).levelDb).toBeCloseTo(sliderToDb(0.7), 5);
    expect(sent[0]?.group).toBe(sent[1]?.group); // one drag
    expect(_faderLaneCountForTests()).toBe(0); // R8: nothing held once settled
  });

  it('R4: a programmatic set (the agent/system door) is its own step and ends the drag', async () => {
    openCore();
    await invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.5]);
    clock += 200;
    fake.now += 200;
    await invokePluginHostMethod('sas-bass', 'setTrackVolume', [IDS.bass, 0.3], IDS.verse);
    clock += 200;
    fake.now += 200;
    await invoke('sas-bass', 'setTrackVolume', [IDS.bass, 0.8]);
    const [drag1, programmatic, drag2] = fake.groups();
    expect(String(drag1)).toMatch(/^ui:vol:/);
    expect(String(programmatic)).toMatch(/^plan:call-/);
    expect(String(drag2)).toMatch(/^ui:vol:/);
    expect(drag2).not.toBe(drag1);
  });

  it('R5: superseded ticks are not logged; the one send is, under the core project\'s ref', async () => {
    openCore();
    await Promise.all([0.5, 0.6, 0.7].map((v) => invoke('sas-bass', 'setTrackVolume', [IDS.bass, v])));
    const rows = IntentLog.getInstance().query({ coreProjectRef: coreState().id });
    expect(rows.filter((r) => r.tool === 'pluginHost:sas-bass.setTrackVolume')).toEqual([]);
    const sends = rows.filter((r) => r.tool === 'dsl_track_volume');
    expect(sends).toHaveLength(1);
    expect((sends[0]?.params as { volume: number }).volume).toBe(0.7);
    expect(IntentLog.getInstance().query({}).filter((r) => r.tool.includes('setTrackVolume'))).toEqual([]);
  });
});

describe('r3: meters and logging (R2, R6, R7)', () => {
  it('R2: when nothing can sound (and no probe is due) the meters make no engine read', async () => {
    openCore();
    mockSound.can = false;
    const read = (jest.fn() as MockFn).mockResolvedValue({ ok: true, data: { tracks: [] } });
    _setCoreMeterEngineForTests(async () => ({ getAllTrackLevels: read }));
    await expect(invoke('sas-bass', 'getTrackLevels', [])).resolves.toEqual([]);
    expect(read).not.toHaveBeenCalled();
    mockSound.probe = true; // the shared safety-net probe
    await expect(invoke('sas-bass', 'getTrackLevels', [])).resolves.toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('R7: meter reads while a core project opens answer silence, never a refusal or a log line', async () => {
    setCoreProjectOpening(true);
    const warn = console.warn as unknown as MockFn;
    warn.mockClear();
    await expect(invoke('sas-bass', 'getTrackLevels', [])).resolves.toEqual([]);
    await expect(invoke('sas-bass', 'getPanelBusLevels', [IDS.verse])).resolves.toEqual({ leftDb: SILENT_DB, rightDb: SILENT_DB, clipped: false });
    await expect(invokePluginHostMethod('sas-bass', 'getTrackLevels', [], IDS.verse)).resolves.toEqual([]);
    expect(mockHost.getTrackLevels as MockFn).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('R6: on legacy projects every failure is logged as before; on core the limit is per (plugin, method, code, track)', async () => {
    const warn = console.warn as unknown as MockFn;
    warn.mockClear();
    (mockHost.getTrackFreezeState as MockFn).mockRejectedValue(new PluginError('ENGINE_ERROR', 'boom'));
    for (let i = 0; i < 3; i++) await invoke('sas-leg', 'getTrackFreezeState', [IDS.lead]);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('sas-leg.getTrackFreezeState'))).toHaveLength(3);
    openCore();
    warn.mockClear();
    for (let i = 0; i < 3; i++) {
      await invoke('sas-lim', 'getTrackFreezeState', [IDS.lead]);
      await invoke('sas-lim', 'getTrackFreezeState', [IDS.lead2]);
    }
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('sas-lim.getTrackFreezeState'))).toHaveLength(2);
  });
});

describe('S-639 B5 original-session guard at real host mutation boundaries', () => {
  it('refuses a queued preset write after the same package is reopened', async () => {
    openCore();
    const guard = captureCoreGenerationGuard();
    const hold = blocker();
    (mockHost.getValidRoles as MockFn).mockImplementationOnce(() => hold.promise);
    const first = invokePluginHostMethod('sas-bass', 'getValidRoles', [], undefined);
    await waitFor(() => (mockHost.getValidRoles as MockFn).mock.calls.length === 1);
    const writes = jest.fn(async () => ({ ok: true as const, data: { success: true } }));
    _setCoreHostingEngineForTests(async () => ({ coreHostingCall: writes }));
    try {
      const queued = runInCoreGenerationGuard(guard, () => invokePluginHostMethod('sas-bass', 'setPluginState', [IDS.bass, 0, 'SYNTHETIC'], undefined));
      const refused = expect(queued).rejects.toThrow('project changed');
      await flush();
      setCurrentCoreProject(coreState({ openedAt: 1 }));
      hold.release(); await first; await refused;
      expect(writes).not.toHaveBeenCalled(); expect(fake.submits()).toHaveLength(0);
    } finally { hold.release(); _setCoreHostingEngineForTests(null); }
  });
  it('refuses a preset write when reopening happens during awaited engine acquisition', async () => {
    openCore();
    const guard = captureCoreGenerationGuard();
    const hold = blocker(); let acquiring = false;
    const writes = jest.fn(async () => ({ ok: true as const, data: { success: true } }));
    _setCoreHostingEngineForTests(async () => { acquiring = true; await hold.promise; return { coreHostingCall: writes }; });
    try {
      const queued = runInCoreGenerationGuard(guard, () => invokePluginHostMethod('sas-bass', 'setPluginState', [IDS.bass, 0, 'SYNTHETIC'], undefined));
      const refused = expect(queued).rejects.toThrow('project changed');
      await waitFor(() => acquiring);
      setCurrentCoreProject(coreState({ openEpoch: 'reopened' })); hold.release(); await refused;
      expect(writes).not.toHaveBeenCalled(); expect(fake.submits()).toHaveLength(0);
    } finally { hold.release(); _setCoreHostingEngineForTests(null); }
  });
});

describe('S-639 B6 red team M1: the agent door and the slow methods', () => {
  it('with unlockedSlowMethods a long generateWithLLM holds only its prelude; without it, the call holds the chain as before', async () => {
    const slow = blocker();
    mockHost.generateWithLLM = (jest.fn() as MockFn).mockImplementation(() => slow.promise);
    const llm = invokePluginHostMethod('sas-drum', 'generateWithLLM', [{}], IDS.verse, { unlockedSlowMethods: true });
    await flush();
    await expect(invokePluginHostMethod('sas-drum', 'getValidRoles', [], undefined)).resolves.toBe(LEGACY);
    slow.release();
    await expect(llm).resolves.toBe('released');
    const slow2 = blocker();
    (mockHost.generateWithLLM as MockFn).mockImplementation(() => slow2.promise);
    const locked = invokePluginHostMethod('sas-drum', 'generateWithLLM', [{}], IDS.verse);
    await flush();
    let after = false;
    const next = invokePluginHostMethod('sas-drum', 'getValidRoles', [], undefined).then((v) => { after = true; return v; });
    await flush();
    expect(after).toBe(false);
    slow2.release();
    await expect(locked).resolves.toBe('released');
    await expect(next).resolves.toBe(LEGACY);
    delete mockHost.generateWithLLM;
  });

  it("NIT: the core skill host's synchronous methods are the door's SYNC_METHODS", () => {
    expect([...CORE_SKILL_SYNC_METHODS].sort()).toEqual([...SYNC_METHODS].sort());
  });
});

describe('#614: a panel adopt that waited out a project open', () => {
  const CLOSED_SCENE = 'scene-of-the-project-that-was-closed';

  /** Holds a project transition open until released (the open's tail after its synthetic projectLoaded). */
  function holdTransition(): { done: Promise<unknown>; release: () => void } {
    const gate = blocker();
    const done = runExclusiveProjectTransition('open', 'core:/lab/next.sasproject', () => gate.promise);
    return { done, release: gate.release };
  }

  afterEach(() => {
    __resetProjectTransitionGuardForTesting();
  });

  it("the panels' projectLoaded reload (the outgoing scene) is answered, not refused; the new scene's load gets its tracks", async () => {
    openCore();
    const t = holdTransition();
    // projectLoaded reached the panels before they knew the new scenes: they ask with the scene they still hold ...
    const stale = invoke('sas-bass', 'adoptSceneTracks', [], CLOSED_SCENE);
    await flush();
    // ... and a moment later with the new project's scene.
    const fresh = invoke('sas-bass', 'adoptSceneTracks', [], IDS.verse);
    await flush();
    t.release();
    await t.done;
    const staleAnswer = await stale;
    expect((staleAnswer as Record<string, unknown>)[PLUGIN_ERROR_IPC_KEY]).toBeUndefined();
    expect(Array.isArray(staleAnswer)).toBe(true);
    await expect(fresh).resolves.toHaveLength(2);
    expect(legacyCalls()).toBe(0);
  });

  it('the agent / system door answers it the same way (no refusal after the wait)', async () => {
    openCore();
    const t = holdTransition();
    const stale = invokePluginHostMethod('sas-drum', 'adoptSceneTracks', [], CLOSED_SCENE);
    await flush();
    t.release();
    await t.done;
    await expect(stale).resolves.toEqual([]);
  });

  it('a WRITE that waited and names the closed project\'s scene is still refused (nothing written)', async () => {
    openCore();
    const t = holdTransition();
    const write = invoke('sas-bass', 'setTrackMute', [IDS.bass, true], CLOSED_SCENE);
    await flush();
    t.release();
    await t.done;
    await expect(write).rejects.toThrow(/The project changed while this sas-bass\.setTrackMute waited/);
    expect(toolHandlers.every((h) => h.mock.calls.length === 0)).toBe(true);
    expect(findCoreTrack(doc().project, IDS.bass)?.track.muted).toBe(false);
  });
});
