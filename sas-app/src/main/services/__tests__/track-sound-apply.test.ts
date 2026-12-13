/**
 * Regression tests for applySoundDescriptor('synth') — the preset-history /
 * sound-apply path. Before the 2026-06-13 fix it hardcoded 'Surge XT', so on a
 * third-party-instrument track (u-he Diva) it either no-op'd or loaded a SECOND
 * Surge XT. These tests pin that it now targets the track's actual instrument.
 */

import type { PluginInfo, BridgeResult } from '../../../audio-engine/bridge-interface';

// --- Mocks for applySynth's collaborators -------------------------------
const saveTrackPresetState = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { saveTrackPresetState: (...a: unknown[]) => saveTrackPresetState(...a) },
}));

const scheduleProjectSave = jest.fn();
jest.mock('../debounced-project-save', () => ({ scheduleProjectSave: () => scheduleProjectSave() }));

const dbGet = jest.fn();

import { applySoundDescriptor, type ApplySoundContext } from '../track-sound-apply';

const plugin = (name: string): PluginInfo =>
  ({ index: 0, name, type: 'VST3', enabled: true } as unknown as PluginInfo);

const ctx: ApplySoundContext = {
  projectId: 'proj1',
  dbId: 'db-track-1',
  sceneId: 'scene1',
  pluginId: 'synth-generator',
  label: 'Deep Space Diva',
};

interface FakeEngine {
  getPluginList: jest.Mock<Promise<BridgeResult<PluginInfo[]>>, [string]>;
  setPluginState: jest.Mock;
  setRawPluginState: jest.Mock;
  loadPlugin: jest.Mock;
}

function makeEngine(plugins: PluginInfo[]): FakeEngine {
  return {
    getPluginList: jest.fn(async (_trackId: string) => ({ ok: true, data: plugins } as BridgeResult<PluginInfo[]>)),
    setPluginState: jest.fn(async () => ({ ok: true, data: { success: true } })),
    setRawPluginState: jest.fn(async () => ({ ok: true, data: { success: true } })),
    loadPlugin: jest.fn(async () => ({ ok: true, data: 0 })),
  };
}

beforeEach(() => {
  saveTrackPresetState.mockClear();
  scheduleProjectSave.mockClear();
  dbGet.mockReset();
});

describe("applySoundDescriptor('synth') targets the real instrument", () => {
  it('applies to a loaded Diva instrument WITHOUT loading Surge XT', async () => {
    const engine = makeEngine([plugin('Diva'), plugin('Volume & Pan')]);

    const res = await applySoundDescriptor(
      engine as never,
      'eng-track-1',
      'synth',
      { state: 'DIVA_STATE_BLOB' },
      ctx,
    );

    expect(res.ok).toBe(true);
    // Targeted the Diva instrument at index 0...
    expect(engine.setPluginState).toHaveBeenCalledWith('eng-track-1', 0, 'DIVA_STATE_BLOB');
    // ...and never loaded a stray Surge XT (the old behavior).
    expect(engine.loadPlugin).not.toHaveBeenCalled();
  });

  it('still applies to Surge XT on a default synth track', async () => {
    const engine = makeEngine([plugin('Surge XT'), plugin('Volume & Pan')]);

    const res = await applySoundDescriptor(
      engine as never,
      'eng-track-2',
      'synth',
      { state: 'SURGE_BLOB' },
      ctx,
    );

    expect(res.ok).toBe(true);
    expect(engine.setPluginState).toHaveBeenCalledWith('eng-track-2', 0, 'SURGE_BLOB');
    expect(engine.loadPlugin).not.toHaveBeenCalled();
  });

  it('falls back to Surge XT only when the track has no custom instrument id', async () => {
    const engine = makeEngine([plugin('Volume & Pan')]);
    engine.getPluginList
      .mockResolvedValueOnce({ ok: true, data: [plugin('Volume & Pan')] } as BridgeResult<PluginInfo[]>)
      .mockResolvedValueOnce({ ok: true, data: [plugin('Surge XT'), plugin('Volume & Pan')] } as BridgeResult<PluginInfo[]>);
    dbGet.mockReturnValue({ instrument_plugin_id: null });

    const res = await applySoundDescriptor(
      engine as never,
      'eng-track-4',
      'synth',
      { state: 'SURGE_BLOB' },
      ctx,
    );

    expect(res.ok).toBe(true);
    expect(engine.loadPlugin).toHaveBeenCalledWith('eng-track-4', 'Surge XT');
  });

  it('rejects a descriptor with no state blob', async () => {
    const engine = makeEngine([plugin('Diva')]);
    const res = await applySoundDescriptor(engine as never, 'eng-track-5', 'synth', {}, ctx);
    expect(res.ok).toBe(false);
    expect(engine.setPluginState).not.toHaveBeenCalled();
  });
});

describe("applySoundDescriptor('synth') honors the raw/ValueTree stateType", () => {

  it('defaults a descriptor with no stateType to ValueTree (legacy entries)', async () => {
    const engine = makeEngine([plugin('Surge XT'), plugin('Volume & Pan')]);

    const res = await applySoundDescriptor(
      engine as never,
      'eng-track-legacy',
      'synth',
      { state: 'LEGACY_BLOB' },
      ctx,
    );

    expect(res.ok).toBe(true);
    expect(engine.setPluginState).toHaveBeenCalledWith('eng-track-legacy', 0, 'LEGACY_BLOB');
    expect(engine.setRawPluginState).not.toHaveBeenCalled();
  });
});
