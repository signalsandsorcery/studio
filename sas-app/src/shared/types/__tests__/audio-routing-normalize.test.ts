/**
 * Tests for the single-output routing model: legacy-config migration
 * (normalizeAudioRoutingConfig) and device clamping (resolveOutputPairForDevice).
 */

import {
  DEFAULT_AUDIO_ROUTING_CONFIG,
  channelPairsEqual,
  isChannelPair,
  normalizeAudioRoutingConfig,
  resolveOutputPairForDevice,
  type ChannelPair,
} from '../audio-routing.types';

/** A config as persisted before the single-output collapse. */
function legacyConfig(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    mode: 'audience',
    outputDeviceId: 'Interface',
    soloOutputPair: { left: 1, right: 2 },
    cueOutputPair: { left: 1, right: 2 },
    masterOutputPair: { left: 3, right: 4 },
    deckAssignments: { 'loop-a': 'cue', 'loop-b': 'main' },
    inputDeviceId: 'Mic',
    recordingLatencyOffsetSamples: 256,
    recordingInputGainDb: -3,
    followSystemDefault: false,
    ...overrides,
  };
}

describe('normalizeAudioRoutingConfig', () => {
  it('passes a new-shape config through unchanged', () => {
    const config = {
      outputDeviceId: 'Interface',
      outputPair: { left: 3, right: 4 },
      inputDeviceId: '',
      recordingLatencyOffsetSamples: 0,
      recordingInputGainDb: 0,
      followSystemDefault: true,
    };
    expect(normalizeAudioRoutingConfig(config)).toEqual(config);
  });

  it('migrates a legacy audience config to its CUE pair (where composition played)', () => {
    const result = normalizeAudioRoutingConfig(
      legacyConfig({ cueOutputPair: { left: 1, right: 2 }, masterOutputPair: { left: 3, right: 4 } })
    );
    expect(result.outputPair).toEqual({ left: 1, right: 2 });
  });

  it('migrates a legacy audience config whose cue was on 3-4', () => {
    const result = normalizeAudioRoutingConfig(
      legacyConfig({ cueOutputPair: { left: 3, right: 4 }, masterOutputPair: { left: 1, right: 2 } })
    );
    expect(result.outputPair).toEqual({ left: 3, right: 4 });
  });

  it('migrates a legacy stream config to its cue pair too', () => {
    const result = normalizeAudioRoutingConfig(
      legacyConfig({ mode: 'stream', cueOutputPair: { left: 5, right: 6 } })
    );
    expect(result.outputPair).toEqual({ left: 5, right: 6 });
  });

  it('migrates a legacy solo config to its SOLO pair (what the engine played)', () => {
    const result = normalizeAudioRoutingConfig(
      legacyConfig({
        mode: 'solo',
        soloOutputPair: { left: 3, right: 4 },
        cueOutputPair: { left: 1, right: 2 },
      })
    );
    expect(result.outputPair).toEqual({ left: 3, right: 4 });
  });

  it('drops every legacy key and keeps the scalar fields', () => {
    const result = normalizeAudioRoutingConfig(legacyConfig({}));
    expect(Object.keys(result).sort()).toEqual(
      [
        'followSystemDefault',
        'inputDeviceId',
        'outputDeviceId',
        'outputPair',
        'recordingInputGainDb',
        'recordingLatencyOffsetSamples',
      ].sort()
    );
    expect(result.outputDeviceId).toBe('Interface');
    expect(result.inputDeviceId).toBe('Mic');
    expect(result.recordingLatencyOffsetSamples).toBe(256);
    expect(result.recordingInputGainDb).toBe(-3);
    expect(result.followSystemDefault).toBe(false);
  });

  it('prefers a valid outputPair over any legacy pair', () => {
    const result = normalizeAudioRoutingConfig(
      legacyConfig({ mode: 'solo', outputPair: { left: 7, right: 8 } })
    );
    expect(result.outputPair).toEqual({ left: 7, right: 8 });
  });

  it('falls back to defaults for garbage input', () => {
    for (const raw of [undefined, null, 42, 'config', [], {}]) {
      expect(normalizeAudioRoutingConfig(raw)).toEqual(DEFAULT_AUDIO_ROUTING_CONFIG);
    }
  });

  it('falls back to 1-2 when every pair is malformed', () => {
    const result = normalizeAudioRoutingConfig({
      outputPair: { left: 0, right: 1 },
      cueOutputPair: { left: 'a', right: 2 },
    });
    expect(result.outputPair).toEqual({ left: 1, right: 2 });
  });

  it('defaults followSystemDefault to true when absent (older configs)', () => {
    const result = normalizeAudioRoutingConfig({ outputPair: { left: 1, right: 2 } });
    expect(result.followSystemDefault).toBe(true);
  });

  it('never shares the default pair object with its result', () => {
    const result = normalizeAudioRoutingConfig(undefined);
    result.outputPair.left = 99;
    expect(DEFAULT_AUDIO_ROUTING_CONFIG.outputPair.left).toBe(1);
  });
});

describe('resolveOutputPairForDevice', () => {
  const pairs = (...lefts: number[]): ChannelPair[] =>
    lefts.map((left: number): ChannelPair => ({ left, right: left + 1 }));

  it('keeps a pair the device has', () => {
    expect(resolveOutputPairForDevice({ left: 3, right: 4 }, pairs(1, 3, 5))).toEqual({ left: 3, right: 4 });
  });

  it('falls back to 1-2 when the device lacks the pair (interface → laptop speakers)', () => {
    expect(resolveOutputPairForDevice({ left: 3, right: 4 }, pairs(1))).toEqual({ left: 1, right: 2 });
  });

  it('falls back to the first pair when the device somehow lacks 1-2', () => {
    expect(resolveOutputPairForDevice({ left: 9, right: 10 }, pairs(3, 5))).toEqual({ left: 3, right: 4 });
  });

  it('keeps the pair when capabilities list no pairs (unknown)', () => {
    expect(resolveOutputPairForDevice({ left: 3, right: 4 }, [])).toEqual({ left: 3, right: 4 });
  });
});

describe('isChannelPair / channelPairsEqual', () => {
  it('accepts 1-based integer pairs only', () => {
    expect(isChannelPair({ left: 1, right: 2 })).toBe(true);
    expect(isChannelPair({ left: 0, right: 1 })).toBe(false);
    expect(isChannelPair({ left: 1.5, right: 2 })).toBe(false);
    expect(isChannelPair({ left: 1 })).toBe(false);
    expect(isChannelPair(null)).toBe(false);
  });

  it('compares by value, not identity', () => {
    expect(channelPairsEqual({ left: 3, right: 4 }, { left: 3, right: 4 })).toBe(true);
    expect(channelPairsEqual({ left: 3, right: 4 }, { left: 1, right: 2 })).toBe(false);
  });
});
