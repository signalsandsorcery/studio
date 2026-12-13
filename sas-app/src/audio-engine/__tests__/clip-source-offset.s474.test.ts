/**
 * S-474 (b), app half of S-475: `audio.addClip` / `audio.addClipAtSample` take an optional
 * `sourceOffsetSamples` (frames of the clip FILE at the file's own rate; the clip skips that many
 * frames of its head). The wrappers take the head to skip as `{frames, sampleRate}` (frames counted
 * at that rate) and convert it to frames of the file the engine actually receives: the wrapper
 * resamples to the device rate first, so that file can have another rate.
 *
 * An engine older than S-475 ignores the param and does not echo it: the clip then plays unoffset
 * (today's clamp), the result says `sourceOffsetSamples: 0`, and that is logged once.
 */
import { EngineClientCore } from '../engine-client-core';
import { AudioMethods, _resetSourceOffsetFallbackLogForTesting } from '../engine-mixins/audio';
import type { BridgeResult } from '../bridge-interface';

const mockEnsure = jest.fn<Promise<string>, [string, number]>();
const mockReadRate = jest.fn<number | undefined, [string]>();
jest.mock('../../main/services/audio-resample', () => ({
  ensureFileMatchesSampleRate: (p: string, r: number) => mockEnsure(p, r),
  readWavSampleRate: (p: string) => mockReadRate(p),
}));

interface Call { method: string; params: Record<string, unknown> }

class TestAudioEngine extends AudioMethods(EngineClientCore) {
  calls: Call[] = [];
  deviceRate = 48000;
  /** The add reply; `echo` = what the engine echoes as sourceOffsetSamples (undefined = old engine). */
  addReply: (params: Record<string, unknown>) => BridgeResult<unknown> = (params) => ({
    ok: true,
    data: { success: true, clipId: 'clip-1', sourceOffsetSamples: params.sourceOffsetSamples ?? 0 },
  });

  protected async callMethod<T>(method: string, params: Record<string, unknown> = {}): Promise<BridgeResult<T>> {
    if (method === 'audio.getEngineSampleRate') {
      return { ok: true, data: { sampleRate: this.deviceRate } as unknown as T };
    }
    this.calls.push({ method, params });
    return this.addReply(params) as BridgeResult<T>;
  }

  lastAdd(): Call {
    const c = this.calls.at(-1);
    if (!c) throw new Error('no add call');
    return c;
  }
}

let logSpy: jest.SpyInstance;
beforeEach(() => {
  _resetSourceOffsetFallbackLogForTesting();
  mockEnsure.mockReset().mockImplementation(async (p: string) => p);
  mockReadRate.mockReset().mockReturnValue(48000);
  logSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => logSpy.mockRestore());

describe('S-474 (b): addAudioClipAtSample / addAudioClip send the head to skip', () => {
  it('a 48 kHz file on a 48 kHz engine: N is sent as given and the echo is reported', async () => {
    const eng = new TestAudioEngine();
    const res = await eng.addAudioClipAtSample('t1', '/rec/take.wav', 0, 48000, { frames: 2400, sampleRate: 48000 });
    expect(eng.lastAdd()).toEqual({
      method: 'audio.addClipAtSample',
      params: { trackId: 't1', filePath: '/rec/take.wav', samplePosition: 0, sampleRate: 48000, sourceOffsetSamples: 2400 },
    });
    expect(res).toMatchObject({ ok: true, sourceOffsetSamples: 2400 });
  });

  it('a resampled file: N counts frames of the file the engine receives (44.1k frames → 48k file)', async () => {
    mockEnsure.mockImplementation(async () => '/cache/take-48k.wav');
    mockReadRate.mockImplementation((p: string) => (p === '/cache/take-48k.wav' ? 48000 : 44100));
    const eng = new TestAudioEngine();
    await eng.addAudioClipAtSample('t1', '/stems/a-44k.wav', 0, 44100, { frames: 4410, sampleRate: 44100 });
    expect(eng.lastAdd().params).toMatchObject({ filePath: '/cache/take-48k.wav', sourceOffsetSamples: 4800 });
  });

  it('a file the resampler could not convert keeps its own rate (48k-counted head → 44.1k frames)', async () => {
    mockReadRate.mockReturnValue(44100);
    const eng = new TestAudioEngine();
    await eng.addAudioClip('t1', '/rec/take-44k.wav', 0, 0, { frames: 4800, sampleRate: 48000 });
    expect(eng.lastAdd()).toEqual({
      method: 'audio.addClip',
      params: { trackId: 't1', filePath: '/rec/take-44k.wav', position: 0, gainDb: 0, sourceOffsetSamples: 4410 },
    });
  });

  it('an old engine (no echo): the call still succeeds, the result says 0 and it is logged once', async () => {
    const eng = new TestAudioEngine();
    eng.addReply = () => ({ ok: true, data: { success: true, clipId: 'clip-old' } });
    const first = await eng.addAudioClipAtSample('t1', '/rec/take.wav', 0, 48000, { frames: 2400, sampleRate: 48000 });
    const second = await eng.addAudioClip('t1', '/rec/take.wav', 0, 0, { frames: 2400, sampleRate: 48000 });
    expect(first).toMatchObject({ ok: true, sourceOffsetSamples: 0 });
    expect(second).toMatchObject({ ok: true, sourceOffsetSamples: 0 });
    const lines = logSpy.mock.calls.filter((c) => String(c[0]).includes('sourceOffsetSamples'));
    expect(lines).toHaveLength(1);
  });

  it('no head to skip: the params are exactly what they were before (positive offsets unchanged)', async () => {
    const eng = new TestAudioEngine();
    const res = await eng.addAudioClipAtSample('t1', '/rec/take.wav', 4800, 48000);
    expect(eng.lastAdd().params).toEqual({ trackId: 't1', filePath: '/rec/take.wav', samplePosition: 4800, sampleRate: 48000 });
    expect(res).toEqual({ ok: true, data: { success: true, clipId: 'clip-1', sourceOffsetSamples: 0 } });
    await eng.addAudioClip('t1', '/rec/take.wav', 0.1);
    expect(eng.lastAdd().params).toEqual({ trackId: 't1', filePath: '/rec/take.wav', position: 0.1, gainDb: 0 });
    expect(mockReadRate).not.toHaveBeenCalled();
  });

  it('a file whose rate cannot be read (not a canonical WAV): the head is not sent, the clip plays unoffset', async () => {
    mockReadRate.mockReturnValue(undefined);
    const eng = new TestAudioEngine();
    const res = await eng.addAudioClip('t1', '/rec/take.mp3', 0, 0, { frames: 2400, sampleRate: 48000 });
    expect(eng.lastAdd().params).not.toHaveProperty('sourceOffsetSamples');
    expect(res).toMatchObject({ ok: true, sourceOffsetSamples: 0 });
  });

  it('an engine refusal (N at or past the file end, -32602) is returned as the failure it is', async () => {
    const eng = new TestAudioEngine();
    eng.addReply = () => ({ ok: false, error: 'sourceOffsetSamples 999999 is at or past the file end', errorCode: 'INVALID_PARAMS' });
    const res = await eng.addAudioClipAtSample('t1', '/rec/take.wav', 0, 48000, { frames: 999999, sampleRate: 48000 });
    expect(res).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
  });
});
