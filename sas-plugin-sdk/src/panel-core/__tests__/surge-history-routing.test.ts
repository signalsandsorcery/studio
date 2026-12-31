import type { PluginHost, PluginSynthInfo } from '../../types/plugin-sdk.types';
import { createSurgeSoundAdapter } from '../surge-sound-adapter';

const trackId = 'lab-synth-track';
const instrumentId = 'vst3:00112233445566778899aabbccddeeff';
const otherInstrumentId = 'vst3:ffeeddccbbaa99887766554433221100';
const state = 'bGFiLXN0YXRl';

const effect: PluginSynthInfo = { index: 0, name: 'Lab Reverb', type: 'VST3', role: 'fx', enabled: true };
const synth: PluginSynthInfo = { index: 1, name: 'Surge XT', type: 'VST3', role: 'instrument', instrumentId, enabled: true };

function fixture(slots: PluginSynthInfo[], projectId: string | null = null) {
  const api = {
    getTrackPlugins: jest.fn(async () => slots),
    getProjectId: jest.fn(() => projectId),
    getRawPluginState: jest.fn(async () => state),
    getPluginState: jest.fn(),
    setRawPluginState: jest.fn(),
    setPluginState: jest.fn(),
    setTrackInstrument: jest.fn(async () => undefined),
  };
  return { api, adapter: createSurgeSoundAdapter(api as unknown as PluginHost) };
}

it('captures raw state and stable identity from the identified instrument after an effect', async () => {
  const { api, adapter } = fixture([effect, synth]);
  const result = await adapter.captureSoundDescriptor(trackId);
  expect(result).toEqual({ descriptor: { state, stateType: 'raw', instrumentId } });
  expect(api.getRawPluginState).toHaveBeenCalledWith(trackId, 1);
  expect(api.getPluginState).not.toHaveBeenCalled();
  await adapter.restoreHistorySound?.(trackId, result?.descriptor);
  expect(api.setRawPluginState).toHaveBeenCalledWith(trackId, 1, state);
  expect(api.setPluginState).not.toHaveBeenCalled();
});

it('uses the wrapped setter for a wrapped entry with the matching identity', async () => {
  const { api, adapter } = fixture([effect, synth]);
  await adapter.restoreHistorySound?.(trackId, { state, instrumentId });
  expect(api.setPluginState).toHaveBeenCalledWith(trackId, 1, state);
  expect(api.setRawPluginState).not.toHaveBeenCalled();
});

it('refuses a state recorded for another instrument', async () => {
  const { api, adapter } = fixture([synth]);
  await expect(adapter.applySound(trackId, { state, stateType: 'raw', instrumentId: otherInstrumentId }))
    .rejects.toThrow('recorded for a different instrument');
  expect(api.setRawPluginState).not.toHaveBeenCalled();
  expect(api.setPluginState).not.toHaveBeenCalled();
});

it.each([
  [effect],
  [effect, { ...synth, role: 'unknown' as const }],
  [synth, { ...synth, index: 2, instrumentId: otherInstrumentId }],
])('refuses a missing or ambiguous instrument for chain %j', async (...slots) => {
  const { api, adapter } = fixture(slots);
  await expect(adapter.applySound(trackId, { state, stateType: 'raw', instrumentId }))
    .rejects.toThrow('no identifiable instrument');
  expect(api.setRawPluginState).not.toHaveBeenCalled();
  expect(api.setPluginState).not.toHaveBeenCalled();
});

it('refuses untagged raw history without writing to a resolved instrument', async () => {
  const { api, adapter } = fixture([synth]);
  await expect(adapter.restoreHistorySound?.(trackId, { state, stateType: 'raw' }))
    .rejects.toThrow('does not identify a compatible instrument');
  expect(api.setRawPluginState).not.toHaveBeenCalled();
  expect(api.setPluginState).not.toHaveBeenCalled();
});

it('preserves the snapshot identity on entries recorded by Import Preset', async () => {
  const { api, adapter } = fixture([synth]);
  const descriptor = adapter.descriptorFromSnapshot({
    kind: 'preset', state, stateType: 'raw', label: 'Imported Lab Patch', instrumentId,
  });
  expect(descriptor).toEqual({ state, stateType: 'raw', instrumentId });
  await adapter.restoreHistorySound?.(trackId, descriptor);
  expect(api.setRawPluginState).toHaveBeenCalledWith(trackId, 1, state);
});

const legacySynth: PluginSynthInfo = { index: 1, name: 'Legacy Synth', type: 'VST3', enabled: true };

it.each(['raw', undefined] as const)('retains role-less legacy restore for state type %s', async (stateType) => {
  const { api, adapter } = fixture([
    { index: 0, name: 'Volume & Pan Plugin', type: 'Internal', enabled: true },
    legacySynth,
  ], 'legacy-db-project');
  await adapter.restoreHistorySound?.(trackId, { state, stateType });
  const expected = stateType === 'raw' ? api.setRawPluginState : api.setPluginState;
  const other = stateType === 'raw' ? api.setPluginState : api.setRawPluginState;
  expect(expected).toHaveBeenCalledWith(trackId, 1, state);
  expect(other).not.toHaveBeenCalled();
});

it('refuses a legacy host with no instrument slot', async () => {
  const { api, adapter } = fixture([{ index: 0, name: 'Level Meter', type: 'Internal', enabled: true }]);
  await expect(adapter.restoreHistorySound?.(trackId, { state, stateType: 'raw' }))
    .rejects.toThrow('no identifiable instrument');
  expect(api.setRawPluginState).not.toHaveBeenCalled();
});

it.each([
  { slots: [legacySynth], project: 'core:/synthetic/.sasproject' },
  { slots: [{ ...legacySynth, instrumentId }], project: null },
  { slots: [{ ...legacySynth, role: 'unknown' as const }], project: null },
])('keeps a Core or partially annotated host strict: %j', async ({ slots, project }) => {
  const { api, adapter } = fixture(slots, project);
  await expect(adapter.restoreHistorySound?.(trackId, { state, stateType: 'raw' }))
    .rejects.toThrow('no identifiable instrument');
  expect(api.setRawPluginState).not.toHaveBeenCalled();
});

it('gives a copy the instrument that its sound belongs to before the sound', async () => {
  const { api, adapter } = fixture([synth]);
  const instrument = { pluginId: 'VST3-Surge XT-1-2', name: 'Surge XT' };
  await adapter.copySnapshot(trackId, { kind: 'preset', state, label: 'Pad', stateType: 'raw', instrumentId, instrument });
  expect(api.setTrackInstrument).toHaveBeenCalledWith(trackId, instrument.pluginId);
  expect(api.setTrackInstrument.mock.invocationCallOrder[0]).toBeLessThan(api.setRawPluginState.mock.invocationCallOrder[0]);
});

it('leaves the built-in synth of a copy alone when the sound names no other instrument', async () => {
  const { api, adapter } = fixture([{ ...synth, name: 'Simulacrum', instrumentId: 'internal:simulacrum' }]);
  await adapter.copySnapshot(trackId, { kind: 'preset', state, label: 'Pad', stateType: 'raw', instrumentId: 'internal:simulacrum' });
  expect(api.setTrackInstrument).not.toHaveBeenCalled();
  expect(api.setRawPluginState).toHaveBeenCalledWith(trackId, 1, state);
});

it('puts no state on a copy whose instrument is not installed', async () => {
  const { api, adapter } = fixture([synth]);
  api.setTrackInstrument.mockRejectedValueOnce(new Error('the plugin scan does not list it'));
  await expect(adapter.copySnapshot(trackId, { kind: 'preset', state, label: 'Pad', stateType: 'raw', instrument: { pluginId: 'x', name: 'X' } })).rejects.toThrow('does not list it');
  expect(api.setRawPluginState).not.toHaveBeenCalled();
});
