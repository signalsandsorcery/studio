/**
 * @jest-environment node
 *
 * S-657 (D-499 headless parity): dsl_sound_history / dsl_sound_restore / dsl_sound_favorite / dsl_import_sound on a
 * core project, through the registry. The panel door is real for the history: getSceneData / setSceneData reach the
 * app's core panel storage (S6, core-panel-data-storage.ts) over the S6 fake core, so the history an agent edits is
 * the value the panel's History tab reads and writes, byte for byte (its Surge states as their own blobs, S-655).
 * Every other host call is recorded. Never the music DB or the legacy engine (D-452, D-488).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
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

type Json = Record<string, unknown>;

/** The panel door: the history keys go to the real S6 storage; every other call is recorded and answered here. */
const mockHost: {
  calls: Array<{ pluginId: string; method: string; args: unknown[] }>;
  answer: (method: string, args: unknown[]) => unknown;
  storage: import('../../../services/core-panel-data-storage').PanelDataStorage | null;
  drain: () => Promise<void>;
  /** A setSceneData of a key ending so is refused (the panel data write failing). */
  failSetKeySuffix: string | null;
} = { calls: [], answer: () => undefined, storage: null, drain: async () => undefined, failSetKeySuffix: null };
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[]): Promise<unknown> => {
    mockHost.calls.push({ pluginId, method, args });
    const caller = { pluginId, actor: `plugin:${pluginId}` };
    if ((method === 'getSceneData' || method === 'setSceneData') && mockHost.storage) {
      const scope = { kind: 'scene' as const, sceneId: String(args[0]) };
      if (method === 'getSceneData') return mockHost.storage.get(caller, scope, String(args[1]));
      if (mockHost.failSetKeySuffix !== null && String(args[1]).endsWith(mockHost.failSetKeySuffix)) throw new Error('The project is read-only.');
      await mockHost.storage.set(caller, scope, String(args[1]), args[2]);
      await mockHost.drain();
      return undefined;
    }
    const a = mockHost.answer(method, args);
    if (a instanceof Error) throw a;
    return a;
  },
}));

import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { coreAppDataOnClose } from '../../../services/core-app-data';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { makeCorePanelDataStorage } from '../../../services/core-panel-data-storage';
import { CoreEntityDataWriter } from '../../../services/core-entity-data';
import { _clearBlobCacheForTests } from '../../../services/core-data-blobs';
import { PluginPresetService } from '../../../services/plugin-preset-service';
import { withAppended, withCursor, withFavorite, type TrackSoundHistory } from '../../../services/sound-history-store';
import { soundHistoryTools } from '../../sound-history-tools';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';

const SYNTH = '@signalsandsorcery/synth-generator';
const DRUM = '@signalsandsorcery/drum-generator';
const PAD = '@signalsandsorcery/pad-generator';
const INSTRUMENT_ID = 'vst3:000000000000000000000000190e4fbd';
const INSTRUMENT = { index: 0, name: 'Lab Synth', type: 'VST3', enabled: true, role: 'instrument', instrumentId: INSTRUMENT_ID };
const TOOLS = ['dsl_sound_history', 'dsl_sound_restore', 'dsl_sound_favorite', 'dsl_import_sound', 'dsl_saved_sound_list', 'dsl_saved_sound_save', 'dsl_saved_sound_apply', 'dsl_saved_sound_delete'];

class OwnedFake extends FakeCoreS6 {
  own(trackId: string, pluginId: string): void {
    const t = this.track(trackId);
    if (!t) throw new Error(`no track ${trackId}`);
    (t.track as Json).meta = { 'app.owner': pluginId };
  }
}

const registry = ToolRegistry.getInstance();
let fake: OwnedFake;
let writer: CoreEntityDataWriter;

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

function surgeState(): string {
  return randomBytes(225_000).toString('base64');
}

/** What the panel writes: its `useSoundHistory` commit through `host.setSceneData` (the S6 storage). */
async function panelWrite(pluginId: string, sceneId: string, trackId: string, h: TrackSoundHistory): Promise<void> {
  await mockHost.storage?.set({ pluginId, actor: `plugin:${pluginId}` }, { kind: 'scene', sceneId }, `track:${trackId}:soundHistory`, h);
  await writer.drain();
}

async function panelRead(pluginId: string, sceneId: string, trackId: string): Promise<unknown> {
  return mockHost.storage?.get({ pluginId, actor: `plugin:${pluginId}` }, { kind: 'scene', sceneId }, `track:${trackId}:soundHistory`);
}

/** The value the core stores for a track's history (as the S6 storage sent it: markers for the large states). */
function stored(trackId: string, pluginId: string): string {
  return JSON.stringify(fake.data.get(`track:${trackId}\u0000${pluginId}/soundHistory`));
}

function hostCalls(): unknown[][] {
  return mockHost.calls.filter((c) => c.method !== 'getSceneData' && c.method !== 'setSceneData').map((c) => [c.pluginId, c.method, ...c.args]);
}

function synthHistory(n: number): { h: TrackSoundHistory; states: string[] } {
  let h: TrackSoundHistory = { entries: [], cursor: -1 };
  const states: string[] = [];
  for (let i = 0; i < n; i++) {
    const s = surgeState();
    states.push(s);
    h = withAppended(h, { state: s, stateType: 'valuetree', instrumentId: INSTRUMENT_ID }, `Preset ${i}`, 12);
  }
  return { h, states };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  mockUserData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 's657-'));
  fake = new OwnedFake();
  fake.own(IDS.lead, SYNTH);
  fake.own(IDS.drums, DRUM);
  fake.own(IDS.chorusPad, PAD);
  installFakeCoreS6(fake);
  _clearBlobCacheForTests();
  let t = 0;
  writer = new CoreEntityDataWriter({
    now: () => (t += 1_000),
    setTimer: (fn) => setTimeout(fn, 0),
    clearTimer: () => undefined,
    notify: () => undefined,
    warn: () => undefined,
  });
  mockHost.storage = makeCorePanelDataStorage(writer);
  mockHost.drain = () => writer.drain();
  mockHost.calls = [];
  mockHost.failSetKeySuffix = null;
  mockHost.answer = (m) => (m === 'getTrackPlugins' ? [INSTRUMENT] : undefined);
  registerTools();
});

afterEach(() => {
  coreAppDataOnClose();
  uninstallFakeCoreS6();
  mockHost.storage = null;
  registry.clear();
  fs.rmSync(mockUserData.dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('routes the sound tools on core', () => {
    for (const t of TOOLS) expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
  });
});

describe('dsl_sound_history', () => {
  it("lists the panel's own history (large Surge states included); the legacy reply", async () => {
    const { h } = synthHistory(4);
    await panelWrite(SYNTH, IDS.verse, IDS.lead, withFavorite(h, 1, true));
    const r = await run('dsl_sound_history', { track: IDS.lead });
    expect(r).toMatchObject({
      success: true,
      action: 'dsl_sound_history',
      message: '"Synth Lead" has 4 sounds in history',
      changes: {
        track: 'Synth Lead',
        trackId: IDS.lead,
        family: 'synth',
        cursor: 3,
        entries: [
          { index: 0, label: 'Preset 0', favorite: false, current: false },
          { index: 1, label: 'Preset 1', favorite: true, current: false },
          { index: 2, label: 'Preset 2', favorite: false, current: false },
          { index: 3, label: 'Preset 3', favorite: false, current: true },
        ],
      },
    });
    expect(hostCalls()).toEqual([]);
  });

  it('an empty history; a track no panel owns is refused in words', async () => {
    expect(await run('dsl_sound_history', { track: IDS.lead })).toMatchObject({ success: true, message: '"Synth Lead" has no sound history yet', changes: { cursor: -1, entries: [] } });
    const r = await run('dsl_sound_history', { track: IDS.lead2 });
    expect(r).toMatchObject({ success: false, error: 'track_not_owned' });
  });
});

describe('dsl_sound_restore', () => {
  it("steps back one: the panel's restore (setPluginState on the instrument), the cursor written as the panel writes it", async () => {
    const { h, states } = synthHistory(3);
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    mockHost.calls = [];
    const r = await run('dsl_sound_restore', { track: IDS.lead, undo: true });
    expect(r).toMatchObject({
      success: true,
      message: 'Restored "Synth Lead" → Preset 1',
      changes: { track: 'Synth Lead', trackId: IDS.lead, family: 'synth', restoredIndex: 1, restoredLabel: 'Preset 1', cursor: 1 },
      events: [expect.objectContaining({ type: 'preset:loaded' })],
    });
    expect(hostCalls()).toEqual([
      [SYNTH, 'getTrackPlugins', IDS.lead],
      [SYNTH, 'setPluginState', IDS.lead, 0, states[1]],
    ]);
    // Byte-identical to the panel: what the tool left stored equals what the panel's own commit of the same restore stores.
    const expected = withCursor(h, 1);
    _clearBlobCacheForTests();
    expect(await panelRead(SYNTH, IDS.verse, IDS.lead)).toEqual(expected);
    const byTool = stored(IDS.lead, SYNTH);
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    await panelWrite(SYNTH, IDS.verse, IDS.lead, expected);
    expect(stored(IDS.lead, SYNTH)).toBe(byTool);
  });

  it('a raw state goes back through setRawPluginState; an index out of range, the earliest sound and no history are refused', async () => {
    let h: TrackSoundHistory = { entries: [], cursor: -1 };
    h = withAppended(h, { state: 'RAW-A', stateType: 'raw', instrumentId: INSTRUMENT_ID }, 'Diva A', 12);
    h = withAppended(h, { state: 'RAW-B', stateType: 'raw', instrumentId: INSTRUMENT_ID }, 'Diva B', 12);
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    mockHost.calls = [];
    expect(await run('dsl_sound_restore', { track: IDS.lead, index: 0 })).toMatchObject({ success: true, changes: { restoredIndex: 0 } });
    expect(hostCalls()).toEqual([
      [SYNTH, 'getTrackPlugins', IDS.lead],
      [SYNTH, 'setRawPluginState', IDS.lead, 0, 'RAW-A'],
    ]);
    expect(await run('dsl_sound_restore', { track: IDS.lead, index: 5 })).toMatchObject({ success: false, message: 'index 5 is out of range (0..1).' });
    expect(await run('dsl_sound_restore', { track: IDS.lead, undo: true })).toMatchObject({ success: false, message: '"Synth Lead" is already on its earliest sound — nothing to undo.' });
    expect(await run('dsl_sound_restore', { track: IDS.drums })).toMatchObject({ success: false, message: '"Drums" has no sound history yet.' });
  });

  it('restores a legacy wrapped state by class-derived uniqueId with an FX ahead of the instrument', async () => {
    const state = Buffer.from('<?xml version="1.0"?>\n<PLUGIN type="vst" uniqueId="190e4fbd" state="wrapped"/>').toString('base64');
    const h: TrackSoundHistory = { cursor: 0, entries: [{ descriptor: { state }, label: 'Legacy preset' }] };
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    mockHost.answer = (m) => m === 'getTrackPlugins' ? [
      { index: 0, name: 'Lab Delay', role: 'fx' },
      { ...INSTRUMENT, index: 1 },
    ] : undefined;
    expect(await run('dsl_sound_restore', { track: IDS.lead, index: 0 })).toMatchObject({ success: true });
    expect(hostCalls()).toEqual([[SYNTH, 'getTrackPlugins', IDS.lead], [SYNTH, 'setPluginState', IDS.lead, 1, state]]);
    expect(mockHost.calls.some((call) => call.method === 'setSceneData')).toBe(false);
  });

  it.each([
    ['a matching AU tuple and UID', 'AudioUnit:Synths/aumu,SLsy,SaSL', '61584d40', true],
    ['a different AU subtype', 'AudioUnit:Synths/aumu,SLsx,SaSL', '61584d40', false],
    ['a different AU UID', 'AudioUnit:Synths/aumu,SLsy,SaSL', '61584d41', false],
    ['no AU identity', '', '61584d40', false],
  ])('checks a legacy wrapper with %s', async (_label, filename, uid, success) => {
    const state = Buffer.from(`<PLUGIN type="vst" filename="${filename}" uniqueId="${uid}" state="wrapped"/>`).toString('base64');
    const { h } = synthHistory(2);
    h.entries[0] = { descriptor: { state }, label: 'Legacy AU preset' };
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    mockHost.answer = (method) => method === 'getTrackPlugins'
      ? [{ ...INSTRUMENT, type: 'AudioUnit', instrumentId: 'au:61756d75-534c7379-5361534c' }]
      : undefined;
    expect(await run('dsl_sound_restore', { track: IDS.lead, index: 0 })).toMatchObject({ success });
    expect(hostCalls()).toEqual(success
      ? [[SYNTH, 'getTrackPlugins', IDS.lead], [SYNTH, 'setPluginState', IDS.lead, 0, state]]
      : [[SYNTH, 'getTrackPlugins', IDS.lead]]);
    expect(await panelRead(SYNTH, IDS.verse, IDS.lead)).toEqual(success ? withCursor(h, 0) : h);
  });

  it.each([
    ['the same instrument', INSTRUMENT_ID],
    ['a replacement instrument', 'vst3:00000000000000000000000000000001'],
  ])('refuses legacy raw history without moving the cursor on %s', async (_label, currentId) => {
    const { h } = synthHistory(2);
    h.entries[0] = { descriptor: { state: 'VkMyIQ==', stateType: 'raw' }, label: 'Legacy raw preset' };
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    mockHost.answer = (method) => method === 'getTrackPlugins' ? [{ ...INSTRUMENT, instrumentId: currentId }] : undefined;
    const result = await run('dsl_sound_restore', { track: IDS.lead, index: 0 });
    expect(result).toMatchObject({ success: false, error: 'This sound does not identify the instrument currently on the track.' });
    expect(hostCalls()).toEqual([[SYNTH, 'getTrackPlugins', IDS.lead]]);
    expect(await panelRead(SYNTH, IDS.verse, IDS.lead)).toEqual(h);
  });

  it.each([
    { state: 'raw-state', stateType: 'raw' },
    { state: 'raw-state', stateType: 'raw', instrumentId: 'vst3:00000000000000000000000000000001' },
    { state: Buffer.from('<PLUGIN type="vst" uniqueId="190e4fbe" state="wrapped"/>').toString('base64') },
    { state: Buffer.from('<PLUGIN type="vst" filename="AudioUnit:Synths/aumu,SLsy,SaSL" uniqueId="190e4fbd" state="wrapped"/>').toString('base64') },
    { state: Buffer.from('<PLUGIN type="vst" uniqueId="190e4fbd" state=""/>').toString('base64') },
  ])('refuses ambiguous or incompatible state before a setter and preserves the cursor', async (descriptor) => {
    const { h } = synthHistory(2);
    h.entries[0] = { descriptor, label: 'Legacy preset' };
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    expect(await run('dsl_sound_restore', { track: IDS.lead, index: 0 })).toMatchObject({ success: false });
    expect(hostCalls()).toEqual([[SYNTH, 'getTrackPlugins', IDS.lead]]);
    expect(await panelRead(SYNTH, IDS.verse, IDS.lead)).toEqual(h);
  });

  it.each([
    { owner: DRUM, scene: IDS.verse, track: IDS.drums, descriptor: 'kits/808/kick.wav' },
    { owner: '@signalsandsorcery/instrument-generator', scene: IDS.chorus, track: IDS.chorusPad, descriptor: { displayName: 'Sampler', zones: [] } },
  ])('keeps a selected drum or sampler entry as a no-op ($owner)', async ({ owner, scene, track, descriptor }) => {
    fake.own(track, owner);
    await activeCoreDocument()?.store.resync();
    const h: TrackSoundHistory = { entries: [{ descriptor, label: 'Current sound' }], cursor: 0 };
    await panelWrite(owner, scene, track, h);
    const result = await run('dsl_sound_restore', { track, index: 0 });
    expect(result).toMatchObject({ success: true, message: expect.stringContaining('is already on'), changes: { cursor: 0 } });
    expect(hostCalls()).toEqual([]);
    expect(mockHost.calls.some((call) => call.method === 'setSceneData')).toBe(false);
    expect(await panelRead(owner, scene, track)).toEqual(h);
  });

  it("a drum sound is the drum panel's restore: its sampler and its samplePath", async () => {
    let h: TrackSoundHistory = { entries: [], cursor: -1 };
    h = withAppended(h, 'kits/808/kick.wav', 'kick', 24);
    h = withAppended(h, 'kits/909/kick.wav', 'kick 909', 24);
    await panelWrite(DRUM, IDS.verse, IDS.drums, h);
    mockHost.calls = [];
    const r = await run('dsl_sound_restore', { track: IDS.drums });
    expect(r).toMatchObject({ success: true, changes: { family: 'drum', restoredIndex: 0 }, events: [expect.objectContaining({ type: 'track:instrument-changed' })] });
    expect(hostCalls()).toEqual([[DRUM, 'setTrackDrumKit', IDS.drums, { samplePath: 'kits/808/kick.wav' }]]);
    expect(await mockHost.storage?.get({ pluginId: DRUM, actor: 'x' }, { kind: 'scene', sceneId: IDS.verse }, `track:${IDS.drums}:samplePath`)).toBe('kits/808/kick.wav');
    expect(await panelRead(DRUM, IDS.verse, IDS.drums)).toEqual(withCursor(h, 0));
  });

  it('a drum restore whose samplePath record fails is still a restore: the cursor moves and the reply warns', async () => {
    let h: TrackSoundHistory = { entries: [], cursor: -1 };
    h = withAppended(h, 'kits/808/kick.wav', 'kick', 24);
    h = withAppended(h, 'kits/909/kick.wav', 'kick 909', 24);
    await panelWrite(DRUM, IDS.verse, IDS.drums, h);
    mockHost.calls = [];
    mockHost.failSetKeySuffix = ':samplePath';
    const r = await run('dsl_sound_restore', { track: IDS.drums });
    expect(r).toMatchObject({
      success: true,
      message: expect.stringMatching(/^Restored "Drums" → kick\. Warning: The sample was loaded, but the panel's record of it could not be saved \(The project is read-only\)\.$/),
      changes: { restoredIndex: 0, cursor: 0, warnings: [expect.stringMatching(/could not be saved/)] },
    });
    expect(hostCalls()).toEqual([[DRUM, 'setTrackDrumKit', IDS.drums, { samplePath: 'kits/808/kick.wav' }]]);
    expect(await panelRead(DRUM, IDS.verse, IDS.drums)).toEqual(withCursor(h, 0));
  });

  it("a host refusal is the tool's failure, and the cursor stays", async () => {
    const { h } = synthHistory(2);
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    mockHost.answer = (m) => (m === 'setPluginState' ? new Error('Surge XT rejected the state.') : m === 'getTrackPlugins' ? [INSTRUMENT] : undefined);
    const r = await run('dsl_sound_restore', { track: IDS.lead });
    expect(r).toMatchObject({ success: false, message: 'Failed to restore "Preset 0" on "Synth Lead".', error: 'Surge XT rejected the state.' });
    expect(await panelRead(SYNTH, IDS.verse, IDS.lead)).toEqual(h);
  });
});

describe('dsl_sound_favorite', () => {
  it("toggles the star as the panel does (the SDK hook's rule)", async () => {
    const { h } = synthHistory(2);
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    const r = await run('dsl_sound_favorite', { track: IDS.lead, index: 0 });
    expect(r).toMatchObject({ success: true, message: 'Favorited "Preset 0" on "Synth Lead"', changes: { index: 0, favorite: true } });
    expect(await panelRead(SYNTH, IDS.verse, IDS.lead)).toEqual(withFavorite(h, 0));
    expect(await run('dsl_sound_favorite', { track: IDS.lead, index: 0, favorite: false })).toMatchObject({ success: true, changes: { favorite: false } });
    expect(await run('dsl_sound_favorite', { track: IDS.lead, index: 9 })).toMatchObject({ success: false, message: 'index 9 is out of range (0..1).' });
    expect(hostCalls()).toEqual([]);
  });
});

describe('dsl_import_sound', () => {
  it("copies the source panel's sound (getTrackSound) onto the target and records it in the target's history", async () => {
    const { h } = synthHistory(2);
    await panelWrite(SYNTH, IDS.verse, IDS.lead, h);
    const raw = surgeState();
    mockHost.calls = [];
    mockHost.answer = (m) =>
      m === 'getTrackSound' ? { kind: 'preset', state: raw, label: 'Glass Pad', stateType: 'raw', instrumentId: INSTRUMENT_ID } : m === 'getTrackPlugins' ? [INSTRUMENT] : undefined;
    const r = await run('dsl_import_sound', { sourceSceneId: IDS.chorus, sourceTrack: IDS.chorusPad, targetTrack: IDS.lead });
    expect(r).toMatchObject({
      success: true,
      message: expect.stringMatching(/^Copied "Glass Pad" from ".+" onto "Synth Lead"$/),
      changes: { targetTrack: 'Synth Lead', targetTrackId: IDS.lead, family: 'synth', label: 'Glass Pad' },
    });
    expect(hostCalls()).toEqual([
      [PAD, 'getTrackSound', IDS.chorusPad],
      [SYNTH, 'getTrackPlugins', IDS.lead],
      [SYNTH, 'setRawPluginState', IDS.lead, 0, raw],
    ]);
    _clearBlobCacheForTests();
    expect(await panelRead(SYNTH, IDS.verse, IDS.lead)).toEqual(withAppended(h, { state: raw, stateType: 'raw', instrumentId: INSTRUMENT_ID }, 'Glass Pad', 12));
  });

  it('refuses another family, a source with no sound, and an unknown source track', async () => {
    mockHost.answer = (m) => (m === 'getTrackSound' ? null : undefined);
    expect(await run('dsl_import_sound', { sourceSceneId: IDS.chorus, sourceTrack: IDS.chorusPad, targetTrack: IDS.drums })).toMatchObject({
      success: false,
      message: 'Cannot copy a synth sound onto a drum track.',
    });
    expect(await run('dsl_import_sound', { sourceSceneId: IDS.chorus, sourceTrack: IDS.chorusPad, targetTrack: IDS.lead })).toMatchObject({
      success: false,
      message: expect.stringMatching(/has no sound to copy\.$/),
    });
    expect(await run('dsl_import_sound', { sourceSceneId: IDS.chorus, sourceTrack: 'no such track', targetTrack: IDS.lead })).toMatchObject({ success: false });
    expect(hostCalls().filter((c) => c[1] !== 'getTrackSound')).toEqual([]);
  });
});

describe('dsl_saved_sound_*', () => {
  const KICK = '/samples/kick.wav';
  let sounds: Record<string, unknown>;
  /** The panels' real preset files, in this test's folder; `failing` makes one method refuse. */
  let failing: string | null;
  const service = (panel: string) => new PluginPresetService(panel, () => path.join(mockUserData.dir, 'plugin-presets'), () => undefined);

  beforeEach(() => {
    failing = null;
    sounds = { [IDS.lead]: { kind: 'preset', state: 'QUJD', label: 'Init', stateType: 'raw', instrumentId: INSTRUMENT_ID, instrument: { pluginId: 'lab', name: 'Lab Synth' } }, [IDS.drums]: { kind: 'sample', samplePath: KICK, label: 'kick' } };
    mockHost.answer = (method, args) => {
      if (method === failing) return new Error('The disk is full.');
      const panel = mockHost.calls[mockHost.calls.length - 1]!.pluginId;
      switch (method) {
        case 'getTrackPlugins': return [INSTRUMENT];
        case 'getTrackSound': return sounds[String(args[0])] ?? null;
        case 'getPluginPresets': return service(panel).getPresets(args[0] as string | undefined);
        case 'savePluginPreset': return service(panel).save(args[0] as never);
        case 'renamePluginPreset': return service(panel).rename(String(args[0]), String(args[1]));
        case 'deletePluginPreset': return void service(panel).delete(String(args[0]));
        default: return undefined;
      }
    };
  });

  const names = async (track: string) => ((await run('dsl_saved_sound_list', { track })).changes as { sounds: unknown[] }).sounds;

  it('saves a synth sound and puts it back on the track, with an entry in its history and an event', async () => {
    expect(await run('dsl_saved_sound_save', { track: IDS.lead, name: ' Warm sub ' })).toMatchObject({ success: true, message: 'Saved the sound "Warm sub" from "Synth Lead"', changes: { name: 'Warm sub', replaced: false, family: 'synth' } });
    expect(await names(IDS.lead)).toEqual([{ name: 'Warm sub', instrument: 'Lab Synth' }]);
    mockHost.calls = [];
    const r = await run('dsl_saved_sound_apply', { track: IDS.lead, name: 'Warm sub' });
    expect(r).toMatchObject({ success: true, changes: { track: 'Synth Lead', trackId: IDS.lead, family: 'synth', name: 'Warm sub' }, events: [{ type: 'preset:loaded' }] });
    expect(hostCalls()).toContainEqual([SYNTH, 'setRawPluginState', IDS.lead, 0, 'QUJD']);
    expect(await panelRead(SYNTH, IDS.verse, IDS.lead)).toMatchObject({ cursor: 0, entries: [{ label: 'Warm sub', descriptor: { state: 'QUJD', stateType: 'raw', instrumentId: INSTRUMENT_ID } }] });
  });

  it('a drum sound is its sample; each panel lists its own sounds only', async () => {
    await run('dsl_saved_sound_save', { track: IDS.drums, name: 'Thud' });
    expect(await names(IDS.drums)).toEqual([{ name: 'Thud' }]);
    expect(await names(IDS.lead)).toEqual([]);
    mockHost.calls = [];
    expect(await run('dsl_saved_sound_apply', { track: IDS.drums, name: 'Thud' })).toMatchObject({ success: true, events: [{ type: 'track:instrument-changed' }] });
    expect(hostCalls()).toContainEqual([DRUM, 'setTrackDrumKit', IDS.drums, { samplePath: KICK }]);
  });

  it('a name that is taken is replaced only when the call says so', async () => {
    await run('dsl_saved_sound_save', { track: IDS.drums, name: 'Thud' });
    sounds[IDS.drums] = { kind: 'sample', samplePath: '/samples/other.wav', label: 'other' };
    expect(await run('dsl_saved_sound_save', { track: IDS.drums, name: 'Thud' })).toMatchObject({ success: false, error: 'A sound named "Thud" is already saved; nothing was changed.' });
    expect(service(DRUM).getPresets()[0]!.data).toEqual({ descriptor: KICK });
    registry.clear();
    const def = soundHistoryTools.find((x) => x.name === 'dsl_saved_sound_save')!;
    expect([def.irreversible, def.irreversibleWhen?.({ replace: true }), def.irreversibleWhen?.({})]).toEqual([true, true, false]);
    registerTools();
    expect(await run('dsl_saved_sound_save', { track: IDS.drums, name: 'Thud', replace: true })).toMatchObject({ success: true, changes: { replaced: true } });
    expect(service(DRUM).getPresets().map((p) => p.data)).toEqual([{ descriptor: '/samples/other.wav' }]);
  });

  it('deletes by name; an unknown name lists what there is', async () => {
    await run('dsl_saved_sound_save', { track: IDS.drums, name: 'Thud' });
    for (const tool of ['dsl_saved_sound_apply', 'dsl_saved_sound_delete']) {
      expect(await run(tool, { track: IDS.drums, name: 'thud' })).toMatchObject({ success: false, suggestion: expect.stringContaining('Saved: Thud.') });
    }
    expect(await run('dsl_saved_sound_delete', { track: IDS.drums, name: 'Thud' })).toMatchObject({ success: true, changes: { name: 'Thud', family: 'drum' } });
    expect(await names(IDS.drums)).toEqual([]);
  });

  it('renames a sound and keeps what it holds; a name that is taken changes nothing', async () => {
    await run('dsl_saved_sound_save', { track: IDS.drums, name: 'Thud' });
    await run('dsl_saved_sound_save', { track: IDS.drums, name: 'Click' });
    expect(await run('dsl_saved_sound_rename', { track: IDS.drums, name: 'Thud', newName: 'Click' })).toMatchObject({ success: false, error: 'A sound named "Click" is already saved; nothing was changed.' });
    expect(await run('dsl_saved_sound_rename', { track: IDS.drums, name: 'Thud', newName: ' Boom ' })).toMatchObject({ success: true, changes: { name: 'Boom', previousName: 'Thud', family: 'drum' } });
    expect(await names(IDS.drums)).toEqual([{ name: 'Boom' }, { name: 'Click' }]);
    expect(service(DRUM).getPresets().find((p) => p.name === 'Boom')!.data).toEqual({ descriptor: KICK });
    expect(await run('dsl_saved_sound_rename', { track: IDS.drums, name: 'Boom' })).toMatchObject({ success: false, error: '`newName` is required.' });
  });

  it("a panel's other presets are not sounds, and one without a sound in it is not listed", async () => {
    service(DRUM).save({ name: 'Layout', category: 'Views', data: { descriptor: 'x' } });
    service(DRUM).save({ name: 'Empty', category: 'Sounds', data: {} });
    expect(await names(IDS.drums)).toEqual([]);
  });

  it('says why when the track has no sound, plays another instrument, or a write fails', async () => {
    await run('dsl_saved_sound_save', { track: IDS.lead, name: 'Mine' });
    sounds = {};
    expect(await run('dsl_saved_sound_save', { track: IDS.lead, name: 'None' })).toMatchObject({ success: false, error: '"Synth Lead" has no sound to save.' });
    for (const [tool, params] of [['dsl_saved_sound_save', {}], ['dsl_saved_sound_apply', { name: '  ' }], ['dsl_saved_sound_delete', {}]] as const) {
      expect(await run(tool, { track: IDS.lead, ...params })).toMatchObject({ success: false, error: '`name` is required.' });
    }
    const answer = mockHost.answer;
    mockHost.calls = [];
    mockHost.answer = (m, a) => (m === 'getTrackPlugins' ? [{ ...INSTRUMENT, instrumentId: 'vst3:00000000000000000000000000000001' }] : answer(m, a));
    expect(await run('dsl_saved_sound_apply', { track: IDS.lead, name: 'Mine' })).toMatchObject({ success: false, suggestion: expect.stringContaining('Lab Synth') });
    expect(hostCalls().map((c) => c[1])).not.toContain('setRawPluginState');
    expect(await panelRead(SYNTH, IDS.verse, IDS.lead)).toBeNull();
    mockHost.answer = answer;
    for (const [method, tool] of [['getPluginPresets', 'dsl_saved_sound_list'], ['getTrackSound', 'dsl_saved_sound_save'], ['deletePluginPreset', 'dsl_saved_sound_delete']] as const) {
      failing = method;
      expect(await run(tool, { track: IDS.lead, name: 'Mine', replace: true })).toMatchObject({ success: false, error: expect.stringContaining('The disk is full.') });
    }
  });
});
