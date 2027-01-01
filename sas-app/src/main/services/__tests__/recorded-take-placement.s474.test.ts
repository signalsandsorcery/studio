/**
 * S-474 (host half of recorded-take placement; the recorder's half is S-473).
 *
 * (a) The engine's `recording.chunkFinalized` event carries recorderSampleStart / recorderSampleEnd /
 *     boundaryHostTimeNs. The host used to drop all three, so the recorder could never place a take
 *     sample-perfectly. They now reach the plugin as the engine sent them (-1 = "no host-time
 *     anchor", which the SDK documents and the recorder handles).
 * (c) A persisted `offset_samples` with no cue points stored (every recorder take) was converted to
 *     seconds at a flat 44100 Hz: 8.8 % off on a 48 kHz engine. It is now counted in the ENGINE's
 *     rate; a stored cue rate still wins (stems / loops / texture, unchanged).
 *
 * Harness: plugin-host-cue-points.test.ts (same mocks).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

interface MockEngine {
  transportGetBPM: MockFn;
  transportGetState: MockFn;
  getSceneList: MockFn;
  clearAudioClips: MockFn;
  addAudioClip: MockFn;
  addAudioClipAtSample: MockFn;
  getEngineSampleRate: MockFn;
}
const mockEngine: MockEngine = {
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
  clearAudioClips: jest.fn() as MockFn,
  addAudioClip: jest.fn() as MockFn,
  addAudioClipAtSample: jest.fn() as MockFn,
  getEngineSampleRate: jest.fn() as MockFn,
};
type EngineEventListener = (event: { eventName: string; params: Record<string, unknown> }) => void;
const mockEngineListeners: EngineEventListener[] = [];
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation((listener: unknown) => {
    mockEngineListeners.push(listener as EngineEventListener);
    return () => {};
  }),
}));

jest.mock('../audio-texture-service', () => ({
  generateAndSaveAudioTexture: jest.fn(),
  resolveAudioPath: jest.fn().mockImplementation((p: unknown) => p),
  computeLyriaChunkBars: jest.fn().mockImplementation((bars: unknown) => ({
    chunkBars: bars as number,
    repeatCount: 1,
  })),
}));

const mockDbGet = jest.fn() as MockFn;

const mockDataState = new Map<string, unknown>();
jest.mock('../plugin-data-service', () => ({
  PluginDataService: jest.fn().mockImplementation(() => ({
    set: (scope: string, scopeId: string, key: string, value: unknown): void => {
      mockDataState.set(`${scope}|${scopeId}|${key}`, value);
    },
    get: (scope: string, scopeId: string, key: string): unknown =>
      mockDataState.get(`${scope}|${scopeId}|${key}`) ?? null,
    delete: (scope: string, scopeId: string, key: string): void => {
      mockDataState.delete(`${scope}|${scopeId}|${key}`);
    },
    getAll: jest.fn().mockReturnValue({}),
  })),
}));

jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import type { PluginCuePoints, RecordingChunkFinalizedEvent } from '../../../shared/types/plugin-sdk.types';
import { _setCachedEngineSampleRateForTesting } from '../engine-sample-rate';

const RECORDER = '@signalsandsorcery/recorder';
const CUES_44K: PluginCuePoints = {
  schema: 1,
  sample_rate: 44100,
  detected_bpm: 120,
  downbeat_sample: 0,
  beats: [0, 22050, 44100, 66150],
  detected_at: '2026-04-26T12:34:56Z',
};

function makeOwnedHost(): PluginHostImpl {
  const host = new PluginHostImpl(RECORDER, { projectId: 'proj-1' });
  host._setActiveSceneId('scene-X');
  (host as unknown as { ownedTrackIds: Set<string> }).ownedTrackIds.add('engine-1');
  (host as unknown as { engineIdToDbId: Map<string, string> }).engineIdToDbId.set('engine-1', 'db-1');
  return host;
}

/** Runs `fn` with fs.existsSync claiming every file exists (the take WAV is not on disk). */
async function withFilesPresent(fn: () => Promise<void>): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('fs') as { existsSync: (p: string) => boolean };
  const orig = fs.existsSync;
  fs.existsSync = jest.fn().mockReturnValue(true) as unknown as typeof fs.existsSync;
  try {
    await fn();
  } finally {
    fs.existsSync = orig;
  }
}

beforeEach(() => {
  mockEngineListeners.length = 0;
  mockDataState.clear();
  mockDbGet.mockReset().mockReturnValue({ id: 'db-1' });
  mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
  mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
  mockEngine.clearAudioClips.mockReset().mockResolvedValue({ ok: true, data: 1 });
  mockEngine.addAudioClip.mockReset().mockResolvedValue({ ok: true, data: 'clip-id' });
  mockEngine.addAudioClipAtSample.mockReset().mockResolvedValue({ ok: true, data: 'clip-id' });
  mockEngine.getEngineSampleRate.mockReset().mockResolvedValue({ ok: true, data: { sampleRate: 48000 } });
  _setCachedEngineSampleRateForTesting(null);
});

function emitChunk(params: Record<string, unknown>): void {
  for (const l of mockEngineListeners) l({ eventName: 'recording.chunkFinalized', params });
}

describe('S-474 (a): the chunk event reaches the plugin with its sample-perfect fields', () => {
  const base = { filePath: '/rec/take-0.wav', chunkIndex: 0, durationMs: 8000, sampleRate: 48000, channels: 2 };

  it('recorderSampleStart / recorderSampleEnd / boundaryHostTimeNs pass through as the engine sent them', () => {
    const host = makeOwnedHost();
    const got: RecordingChunkFinalizedEvent[] = [];
    host.onRecordingChunkFinalized((e) => got.push(e));

    emitChunk({ ...base, recorderSampleStart: 0, recorderSampleEnd: 384003, boundaryHostTimeNs: 912345678901234 });

    expect(got).toEqual([{ ...base, recorderSampleStart: 0, recorderSampleEnd: 384003, boundaryHostTimeNs: 912345678901234 }]);
  });

  it('the engine\'s -1 "no host-time anchor" sentinel is kept (the SDK documents it; the recorder falls back)', () => {
    const host = makeOwnedHost();
    const got: RecordingChunkFinalizedEvent[] = [];
    host.onRecordingChunkFinalized((e) => got.push(e));

    emitChunk({ ...base, chunkIndex: 1, recorderSampleStart: 384003, recorderSampleEnd: 500000, boundaryHostTimeNs: -1 });

    expect(got[0]).toMatchObject({ chunkIndex: 1, recorderSampleStart: 384003, recorderSampleEnd: 500000, boundaryHostTimeNs: -1 });
  });

  it('the scene\'s start in a take passes through whole, or not at all', () => {
    const host = makeOwnedHost();
    const got: RecordingChunkFinalizedEvent[] = [];
    host.onRecordingChunkFinalized((e) => got.push(e));

    emitChunk({ ...base, deckStart: { chunkFrame: 6212, deckPositionFrames: 0 } });
    emitChunk({ ...base, deckStart: { chunkFrame: 6212 } });
    emitChunk({ ...base, deckStart: null });

    expect(got).toEqual([{ ...base, deckStart: { chunkFrame: 6212, deckPositionFrames: 0 } }, base, base]);
  });

  it('an older engine without the fields still yields the five base fields and no others', () => {
    const host = makeOwnedHost();
    const got: RecordingChunkFinalizedEvent[] = [];
    host.onRecordingChunkFinalized((e) => got.push(e));

    emitChunk({ ...base, recorderSampleStart: 'x', boundaryHostTimeNs: Number.NaN });

    expect(got).toEqual([base]);
  });
});

describe('S-474 (c): offset_samples with no stored cue rate is counted in the engine rate', () => {
  it('setAudioOffsetSamples on a 48 kHz engine re-seats the take at the engine rate, not 44100', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:audio_file_path`, '/rec/take-0.wav');
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await host.setAudioOffsetSamples('engine-1', 4800);
    });
    expect(mockEngine.addAudioClipAtSample).toHaveBeenLastCalledWith('engine-1', '/rec/take-0.wav', 4800, 48000);
  });

  it('a stored cue rate still wins (stems: the offset is in that file\'s frames; unchanged)', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:audio_file_path`, '/rec/stem.wav');
    mockDataState.set(`scene|scene-X|track:db-1:cue_points`, CUES_44K);
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await host.setAudioOffsetSamples('engine-1', 4410);
    });
    expect(mockEngine.addAudioClipAtSample).toHaveBeenLastCalledWith('engine-1', '/rec/stem.wav', 4410, 44100);
    expect(mockEngine.getEngineSampleRate).not.toHaveBeenCalled();
  });

  it('writeAudioClip folds a persisted offset in at the engine rate when no cues are stored', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:offset_samples`, 24000);
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await host.writeAudioClip('engine-1', '/rec/take-0.wav');
    });
    // 24000 frames at 48 kHz = 0.5 s (was 24000 / 44100 = 0.544 s).
    expect(mockEngine.addAudioClip).toHaveBeenLastCalledWith('engine-1', '/rec/take-0.wav', 0.5);
  });

  it('writeAudioClip keeps the cue rate when cues are stored (unchanged)', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:offset_samples`, 22050);
    mockDataState.set(`scene|scene-X|track:db-1:cue_points`, CUES_44K);
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await host.writeAudioClip('engine-1', '/rec/stem.wav');
    });
    expect(mockEngine.addAudioClip).toHaveBeenLastCalledWith('engine-1', '/rec/stem.wav', 0.5);
  });

  it('writeAudioClip after a failed add restores the previous take at the engine rate', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:audio_file_path`, '/rec/take-prev.wav');
    mockDataState.set(`scene|scene-X|track:db-1:offset_samples`, 24000);
    mockEngine.addAudioClip
      .mockResolvedValueOnce({ ok: false, error: 'engine busy' })
      .mockResolvedValueOnce({ ok: true, data: 'clip-back' });
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await expect(host.writeAudioClip('engine-1', '/rec/take-new.wav')).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    });
    expect(mockEngine.addAudioClip).toHaveBeenLastCalledWith('engine-1', '/rec/take-prev.wav', 0.5);
  });

  it('an engine that cannot report its rate falls back to the last known rate, then 48 kHz (never 44100)', async () => {
    mockEngine.getEngineSampleRate.mockResolvedValue({ ok: false, error: 'busy' });
    mockDataState.set(`scene|scene-X|track:db-1:offset_samples`, 48000);
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await host.writeAudioClip('engine-1', '/rec/take-0.wav');
    });
    expect(mockEngine.addAudioClip).toHaveBeenLastCalledWith('engine-1', '/rec/take-0.wav', 1);
  });
});

describe('S-474 (b): a negative offset skips the clip head (S-475 sourceOffsetSamples)', () => {
  /** What the S-475 engine wrapper returns: the head it applied, in file frames. */
  function echoHead(...args: unknown[]): Promise<unknown> {
    const head = args[4] as { frames: number } | undefined;
    return Promise.resolve({ ok: true, data: 'clip-id', sourceOffsetSamples: head ? head.frames : 0 });
  }

  it('setAudioOffsetSamples(-2400) places the take at 0 and skips its first 2400 frames', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:audio_file_path`, '/rec/take-0.wav');
    mockEngine.addAudioClipAtSample.mockImplementation(echoHead);
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await host.setAudioOffsetSamples('engine-1', -2400);
    });
    expect(mockEngine.addAudioClipAtSample).toHaveBeenLastCalledWith(
      'engine-1', '/rec/take-0.wav', 0, 48000, { frames: 2400, sampleRate: 48000 },
    );
  });

  it('a positive offset is sent exactly as before (no head argument)', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:audio_file_path`, '/rec/take-0.wav');
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await host.setAudioOffsetSamples('engine-1', 4800);
    });
    expect(mockEngine.addAudioClipAtSample.mock.calls.at(-1)).toEqual(['engine-1', '/rec/take-0.wav', 4800, 48000]);
  });

  it('a failed add puts the previous NEGATIVE offset back with its head skip', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:audio_file_path`, '/rec/take-0.wav');
    mockDataState.set(`scene|scene-X|track:db-1:offset_samples`, -2400);
    mockEngine.addAudioClipAtSample
      .mockResolvedValueOnce({ ok: false, error: 'engine busy' })
      .mockImplementation(echoHead);
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await expect(host.setAudioOffsetSamples('engine-1', -4800)).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    });
    expect(mockEngine.addAudioClipAtSample.mock.calls).toEqual([
      ['engine-1', '/rec/take-0.wav', 0, 48000, { frames: 4800, sampleRate: 48000 }],
      ['engine-1', '/rec/take-0.wav', 0, 48000, { frames: 2400, sampleRate: 48000 }],
    ]);
  });

  it('setAudioOffsetSamplesCore reports the signed offset as applied, or 0 on an engine older than S-475', async () => {
    const { setAudioOffsetSamplesCore } = await import('../audio-clip-edit-service');
    const { PluginDataService } = await import('../plugin-data-service');
    const ds = new PluginDataService(RECORDER, 'proj-1');
    const ctx = { projectId: 'proj-1', pluginId: RECORDER, sceneId: 'scene-X', dbId: 'db-1', engineTrackId: 'engine-1' };
    mockDataState.set(`scene|scene-X|track:db-1:audio_file_path`, '/rec/take-0.wav');
    const engine = mockEngine as unknown as Parameters<typeof setAudioOffsetSamplesCore>[0];
    await withFilesPresent(async () => {
      mockEngine.addAudioClipAtSample.mockImplementation(echoHead);
      await expect(setAudioOffsetSamplesCore(engine, ctx, -2400, { ds })).resolves.toEqual({ changed: true, appliedSamples: -2400 });
      // Old engine: the wrapper reports no head applied.
      mockEngine.addAudioClipAtSample.mockResolvedValue({ ok: true, data: 'clip-id', sourceOffsetSamples: 0 });
      await expect(setAudioOffsetSamplesCore(engine, ctx, -4800, { ds })).resolves.toEqual({ changed: true, appliedSamples: 0 });
    });
  });

  it('writeAudioClip folds a persisted negative offset in as a head skip at position 0', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:offset_samples`, -2400);
    mockEngine.addAudioClip.mockImplementation(echoHead);
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await host.writeAudioClip('engine-1', '/rec/take-0.wav');
    });
    expect(mockEngine.addAudioClip).toHaveBeenLastCalledWith(
      'engine-1', '/rec/take-0.wav', 0, 0, { frames: 2400, sampleRate: 48000 },
    );
  });

  it('writeAudioClip with a positive offset calls exactly as before', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:offset_samples`, 24000);
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await host.writeAudioClip('engine-1', '/rec/take-0.wav');
    });
    expect(mockEngine.addAudioClip.mock.calls.at(-1)).toEqual(['engine-1', '/rec/take-0.wav', 0.5]);
  });

  it('writeAudioClip after a failed add restores the previous take with its head skip', async () => {
    mockDataState.set(`scene|scene-X|track:db-1:audio_file_path`, '/rec/take-prev.wav');
    mockDataState.set(`scene|scene-X|track:db-1:offset_samples`, -2400);
    mockEngine.addAudioClip
      .mockResolvedValueOnce({ ok: false, error: 'engine busy' })
      .mockImplementation(echoHead);
    await withFilesPresent(async () => {
      const host = makeOwnedHost();
      await expect(host.writeAudioClip('engine-1', '/rec/take-new.wav')).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    });
    expect(mockEngine.addAudioClip).toHaveBeenLastCalledWith(
      'engine-1', '/rec/take-prev.wav', 0, 0, { frames: 2400, sampleRate: 48000 },
    );
  });
});
