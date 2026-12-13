/**
 * S-039 (b): the synth twin of D-025's Sampler rule. `applySoundDescriptor
 * ('synth')` (the agent sound-history restore / copy-sound path) must NOT load
 * a second instrument when the plugin-chain read fails.
 *
 * Steve (D-025): "Go (Recommended)" on "never create a Sampler on a
 * failed/timed-out plugin list"; mgmt's S-039 brief carries the synth version
 * of the same bug. Before S-039 a failed `plugin.list` came back from
 * `getInstrumentPluginIndexSafe` as "not found", and applySynth then called
 * `engine.loadPlugin`, which always INSERTS: a track that already had its synth
 * got a second one.
 *
 * Covered: a timed-out read and a definite read failure both return the typed
 * `chain_unreadable` error and touch nothing (no load, no state write, no DB
 * write, no save); a SUCCESSFUL read that lists no instrument still loads the
 * track's instrument (the explicit edit, unchanged); the Sampler paths carry
 * the same typed code.
 */

import type { PluginInfo, BridgeResult } from '../../../audio-engine/bridge-interface';
import { RPC_TIMEOUT } from '../../../audio-engine/bridge-interface';

const saveTrackPresetState = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { saveTrackPresetState: (...a: unknown[]) => saveTrackPresetState(...a) },
}));

const scheduleProjectSave = jest.fn();
jest.mock('../debounced-project-save', () => ({ scheduleProjectSave: () => scheduleProjectSave() }));

const dbGet = jest.fn();
const dbRun = jest.fn();

import { applySoundDescriptor, type ApplySoundContext } from '../track-sound-apply';

const ctx: ApplySoundContext = {
  projectId: 'proj1',
  dbId: 'db-track-1',
  sceneId: 'scene1',
  pluginId: 'synth-generator',
  label: 'Deep Space Diva',
};

const TIMEOUT: BridgeResult<PluginInfo[]> = { ok: false, error: 'Request timeout: plugin.list', errorCode: RPC_TIMEOUT };
const REFUSED: BridgeResult<PluginInfo[]> = { ok: false, error: 'track not found' };

interface FakeEngine {
  getPluginList: jest.Mock<Promise<BridgeResult<PluginInfo[]>>, [string]>;
  loadPlugin: jest.Mock;
  loadBuiltInPlugin: jest.Mock;
  setPluginState: jest.Mock;
  setRawPluginState: jest.Mock;
  setSamplerSingleSound: jest.Mock;
  setSamplerMultiZone: jest.Mock;
}

function makeEngine(firstRead: BridgeResult<PluginInfo[]>, afterLoad?: BridgeResult<PluginInfo[]>): FakeEngine {
  let reads = 0;
  return {
    getPluginList: jest.fn(async (_trackId: string): Promise<BridgeResult<PluginInfo[]>> => {
      reads += 1;
      return reads === 1 || !afterLoad ? firstRead : afterLoad;
    }),
    loadPlugin: jest.fn(async () => ({ ok: true, data: 0 })),
    loadBuiltInPlugin: jest.fn(async () => ({ ok: true, data: { success: true, trackId: 'eng-1', builtInName: 'sampler', index: 0 } })),
    setPluginState: jest.fn(async () => ({ ok: true, data: { success: true } })),
    setRawPluginState: jest.fn(async () => ({ ok: true, data: { success: true } })),
    setSamplerSingleSound: jest.fn(async () => ({ ok: true })),
    setSamplerMultiZone: jest.fn(async () => ({ ok: true })),
  };
}

function expectUntouched(engine: FakeEngine): void {
  expect(engine.loadPlugin).not.toHaveBeenCalled();
  expect(engine.loadBuiltInPlugin).not.toHaveBeenCalled();
  expect(engine.setPluginState).not.toHaveBeenCalled();
  expect(engine.setRawPluginState).not.toHaveBeenCalled();
  expect(engine.setSamplerSingleSound).not.toHaveBeenCalled();
  expect(engine.setSamplerMultiZone).not.toHaveBeenCalled();
  expect(saveTrackPresetState).not.toHaveBeenCalled();
  expect(dbRun).not.toHaveBeenCalled();
  expect(scheduleProjectSave).not.toHaveBeenCalled();
}

beforeEach(() => {
  saveTrackPresetState.mockClear();
  scheduleProjectSave.mockClear();
  dbGet.mockReset();
  dbRun.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("S-039 (b): applySoundDescriptor('synth') never loads a second synth on a failed read", () => {
  it('a TIMED-OUT plugin.list → typed chain_unreadable, no instrument loaded, nothing written', async () => {
    const engine = makeEngine(TIMEOUT);

    const res = await applySoundDescriptor(engine as never, 'eng-1', 'synth', { state: 'surge-state' }, ctx);

    expectUntouched(engine); // the bug: loadPlugin inserted a second synth here
    expect(res).toMatchObject({ ok: false, code: 'chain_unreadable' });
    expect(res.ok === false && res.error).toMatch(/Request timeout: plugin\.list; not loading an instrument on an unknown chain/);
  });

  it('a definite read failure (raw third-party state) → the same refusal, the chain untouched', async () => {
    const engine = makeEngine(REFUSED);
    dbGet.mockReturnValue({ instrument_plugin_id: 'VST3-Diva-aaaa-bbbb' });

    const res = await applySoundDescriptor(engine as never, 'eng-1', 'synth', { state: 'diva-raw', stateType: 'raw' }, ctx);

    expectUntouched(engine);
    expect(res).toMatchObject({ ok: false, code: 'chain_unreadable' });
  });

  it('fails LOUDLY: the refusal is logged as an error', async () => {
    const engine = makeEngine(TIMEOUT);
    await applySoundDescriptor(engine as never, 'eng-1', 'synth', { state: 'surge-state' }, ctx);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/synth apply refused on track eng-1/));
  });

  it('a SUCCESSFUL read that lists no instrument still loads the track\'s instrument (the explicit edit, unchanged)', async () => {
    const plugin = (index: number, name: string, type: PluginInfo['type'], pluginId: string): PluginInfo =>
      ({ index, name, type, pluginId, enabled: true, hasState: true }) as PluginInfo;
    const utilities: PluginInfo[] = [plugin(0, 'Volume & Pan Plugin', 'internal', '11')];
    const withSurge: PluginInfo[] = [plugin(0, 'Surge XT', 'vst3', '12'), plugin(1, 'Volume & Pan Plugin', 'internal', '11')];
    const engine = makeEngine({ ok: true, data: utilities }, { ok: true, data: withSurge });
    dbGet.mockReturnValue({ instrument_plugin_id: null });

    const res = await applySoundDescriptor(engine as never, 'eng-1', 'synth', { state: 'surge-state' }, ctx);

    expect(res).toEqual({ ok: true });
    expect(engine.loadPlugin).toHaveBeenCalledTimes(1);
    expect(engine.loadPlugin).toHaveBeenCalledWith('eng-1', 'Surge XT');
    expect(engine.setPluginState).toHaveBeenCalledWith('eng-1', 0, 'surge-state');
  });
});

describe('S-039 (b): the Sampler paths carry the same typed code', () => {
  it('drum: a failed read → chain_unreadable, no Sampler loaded', async () => {
    const engine = makeEngine(TIMEOUT);
    const res = await applySoundDescriptor(engine as never, 'eng-1', 'drum', '/lib/kick.wav', ctx);
    expect(res).toMatchObject({ ok: false, code: 'chain_unreadable' });
    expectUntouched(engine);
  });

  it('instrument: a failed read → chain_unreadable, no Sampler loaded', async () => {
    const engine = makeEngine(REFUSED);
    const zones = [{ samplePath: '/lib/c4.wav', rootKey: 60, minKey: 0, maxKey: 127, openEnded: true }];
    const res = await applySoundDescriptor(engine as never, 'eng-1', 'instrument', { displayName: 'choir', zones }, ctx);
    expect(res).toMatchObject({ ok: false, code: 'chain_unreadable' });
    expectUntouched(engine);
  });
});
