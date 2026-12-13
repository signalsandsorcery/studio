/**
 * S-472 (S-468 leftovers): a failed clip edit keeps the engine's typed failure.
 *  - setAudioOffsetSamplesCore's ENGINE error carries the failed call's errorCode / retryable;
 *  - the PluginHost mixin turns it into a PluginError ENGINE_ERROR (it used to throw the raw service
 *    error, so the plugin saw no PluginError code), with the code in details.reason.
 * The mixin runs over a minimal fake base; the data service is an in-memory map; the engine is a fake.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../audio-texture-service', () => ({ resolveAudioPath: (p: string): string => p }));
jest.mock('../../../shared/paths', () => ({ getConsistentUserDataPath: (): string => os.tmpdir() }));
jest.mock('../plugin-data-service', () => ({ PluginDataService: class {} }));

import { AudioClipEditError, setAudioOffsetSamplesCore, type AudioClipEditCtx } from '../audio-clip-edit-service';
import { AudioClipMethods, audioClipEditPluginError } from '../plugin-host-mixins/audio-clip';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import type { EngineClient } from '../../../audio-engine/engine-client';
import type { PluginDataService } from '../plugin-data-service';

type R = { ok: boolean; data?: unknown; error?: string; errorCode?: string; retryable?: boolean };
const engine = {
  clearAudioClips: jest.fn<(t: string) => Promise<R>>(),
  addAudioClipAtSample: jest.fn<(t: string, p: string, s: number, r: number) => Promise<R>>(),
};

let dir: string;
let wav: string;
let store: Map<string, unknown>;
const ds = {
  get: (_s: string, _id: string, k: string): unknown => store.get(k) ?? null,
  set: (_s: string, _id: string, k: string, v: unknown): void => {
    store.set(k, v);
  },
};
const ctx: AudioClipEditCtx = { projectId: 'p1', pluginId: 'stems', sceneId: 'scene-1', dbId: 'row-1', engineTrackId: 'eng-1' };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's472-clip-'));
  wav = path.join(dir, 'a.wav');
  fs.writeFileSync(wav, 'RIFF');
  store = new Map<string, unknown>([['track:row-1:audio_file_path', wav]]);
  engine.clearAudioClips.mockResolvedValue({ ok: true, data: 1 });
  engine.addAudioClipAtSample.mockResolvedValue({ ok: true, data: 'clip' });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const asEngine = engine as unknown as EngineClient;
const asDs = ds as unknown as PluginDataService;

describe('setAudioOffsetSamplesCore keeps the engine failure (S-472)', () => {
  it('a failed clear carries its errorCode and retry flag', async () => {
    engine.clearAudioClips.mockResolvedValue({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY_PLUGIN_LOADING', retryable: true });
    const err = await setAudioOffsetSamplesCore(asEngine, ctx, 4410, { ds: asDs }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AudioClipEditError);
    expect((err as AudioClipEditError).code).toBe('ENGINE');
    expect((err as AudioClipEditError).engineFailure).toEqual({ error: 'busy', errorCode: 'ENGINE_BUSY_PLUGIN_LOADING', retryable: true });
  });

  it('a failed add carries the ADD failure (not the put-back result)', async () => {
    engine.addAudioClipAtSample
      .mockResolvedValueOnce({ ok: false, error: 'timed out', errorCode: 'RPC_TIMEOUT' })
      .mockResolvedValueOnce({ ok: true, data: 'clip' });
    const err = (await setAudioOffsetSamplesCore(asEngine, ctx, 4410, { ds: asDs }).catch((e: unknown) => e)) as AudioClipEditError;
    expect(err.engineFailure?.errorCode).toBe('RPC_TIMEOUT');
    expect(store.get('track:row-1:offset_samples')).toBeUndefined();
  });
});

describe('audioClipEditPluginError (S-472)', () => {
  it('VALIDATION → VALIDATION_ERROR, FILE_NOT_FOUND → FILE_NOT_FOUND', () => {
    expect(audioClipEditPluginError(new AudioClipEditError('VALIDATION', 'bad'), 'm').code).toBe('VALIDATION_ERROR');
    expect(audioClipEditPluginError(new AudioClipEditError('FILE_NOT_FOUND', 'gone'), 'm').code).toBe('FILE_NOT_FOUND');
  });

  it('ENGINE → ENGINE_ERROR with the typed code and retry flag in details', () => {
    const e = audioClipEditPluginError(
      new AudioClipEditError('ENGINE', 'clear failed', { error: 'x', errorCode: 'METHOD_NOT_FOUND', retryable: false }),
      'setAudioOffsetSamples'
    );
    expect(e).toBeInstanceOf(PluginError);
    expect(e.code).toBe('ENGINE_ERROR');
    expect(e.message).toBe('setAudioOffsetSamples: clear failed');
    expect(e.details).toEqual({ reason: 'METHOD_NOT_FOUND', retryable: false });
  });

  it('ENGINE with no engine failure attached → ENGINE_ERROR without details', () => {
    const e = audioClipEditPluginError(new AudioClipEditError('ENGINE', 'trim-range failed'), 'commitTrimWindow');
    expect(e.code).toBe('ENGINE_ERROR');
    expect(e.details).toBeUndefined();
  });
});

describe('PluginHost setAudioOffsetSamples: an engine failure is a PluginError (S-472)', () => {
  class FakeCore {
    activeSceneId: string | null = 'scene-1';
    dataService: unknown = ds;
    projectId = 'p1';
    pluginId = 'stems';
    assertOwned(): void {}
    async resolvePluginDbId(): Promise<string> {
      return 'row-1';
    }
    async getEngine(): Promise<unknown> {
      return engine;
    }
  }
  // The mixin only reaches the members FakeCore provides.
  const Host = AudioClipMethods(FakeCore as unknown as Parameters<typeof AudioClipMethods>[0]);

  it('used to rethrow the raw service error; now ENGINE_ERROR with the engine code', async () => {
    engine.clearAudioClips.mockResolvedValue({ ok: false, error: 'no such track', errorCode: 'TRACK_NOT_FOUND' });
    const host = new Host();
    const err = await host.setAudioOffsetSamples('eng-1', 4410).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginError);
    expect((err as PluginError).code).toBe('ENGINE_ERROR');
    expect((err as PluginError).message).toMatch(/^setAudioOffsetSamples: offset not applied/);
    expect((err as PluginError).details).toEqual({ reason: 'TRACK_NOT_FOUND' });
  });

  it('a successful offset still resolves', async () => {
    const host = new Host();
    await expect(host.setAudioOffsetSamples('eng-1', 4410)).resolves.toBeUndefined();
    expect(store.get('track:row-1:offset_samples')).toBe(4410);
  });
});
