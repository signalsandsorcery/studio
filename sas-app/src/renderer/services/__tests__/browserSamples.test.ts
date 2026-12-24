import { buildWav, encodeSamples } from '../../../shared/audio/loop-wav';
import type { BrowserPluginTrack } from '../browserPluginState';

const mockFiles = new Map<string, ArrayBuffer>();
let mockFull = false;
const mockWritten = new Map<string, number>();
jest.mock('../browserByteStore', () => ({
  createByteStore: () => ({
    write: async (name: string, bytes: ArrayBuffer) => {
      if (mockFull) throw new DOMException('no room', 'QuotaExceededError');
      mockFiles.set(name, bytes);
      return 'opfs';
    },
    read: async (name: string) => {
      const bytes = mockFiles.get(name);
      if (!bytes) throw new Error('NotFoundError');
      return { arrayBuffer: async () => bytes };
    },
    has: async (name: string, storage: string) => storage === 'opfs' && mockFiles.has(name),
    remove: async (name: string) => { mockFiles.delete(name); },
    written: async () => [...mockWritten].map(([name, at]) => ({ name, at })),
  }),
}));
jest.mock('../browserWavImport', () => ({
  sha256Hex: async (bytes: Uint8Array) => jest.requireActual<typeof import('node:crypto')>('node:crypto')
    .createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
}));

import { BrowserSamples, keepAudio, loopPlace, openedAudio, readAudioPath, readTrackAudio, secondsToNextBar, sweepAudio, trackAudioOf, type SampleHost } from '../browserSamples';

const LOOPS = '@signalsandsorcery/loops';

function wav(seconds: number, level = 0.5): Uint8Array {
  const samples = new Float64Array(Math.round(seconds * 8000)).map((_, i) => level * Math.sin(i / 5));
  const fmt = {
    audioFormat: 1, channels: 1, sampleRate: 8000, byteRate: 16000, blockAlign: 2, bitsPerSample: 16,
    dataStart: 44, dataSize: samples.length * 2, fmtChunkSize: 16,
  };
  return buildWav(fmt, encodeSamples(samples, fmt));
}
const file = (name: string, bytes: Uint8Array): File =>
  ({ name, size: bytes.length, arrayBuffer: async () => bytes.slice().buffer }) as unknown as File;

function setup(scene: { bars: number; bpm: number; timeSignature?: string } = { bars: 2, bpm: 120 }) {
  const engine = { bpm: jest.fn(async () => 97.6), stretch: jest.fn(async (bytes: Uint8Array) => bytes) };
  const warn = jest.fn();
  let tracks: BrowserPluginTrack[] = [];
  const sources: { start: jest.Mock; stop: jest.Mock }[] = [];
  const decode = jest.fn(async (): Promise<unknown> => ({}));
  const context = {
    currentTime: 10, decodeAudioData: decode,
    createBufferSource: () => {
      const source = { start: jest.fn(), stop: jest.fn(), connect: jest.fn(), disconnect: jest.fn() };
      sources.push(source);
      return source;
    },
  };
  const samples = new BrowserSamples({
    engine, warn, scene: () => scene, tracks: () => tracks,
    audio: {
      ensureContext: () => context, resume: async () => undefined, previewOutput: () => ({}),
      getState: () => ({ playing: true, positionBeats: 3, bpm: 120, beatsPerBar: 4 }),
    },
  } as unknown as SampleHost);
  const call = <T>(method: string, ...args: unknown[]) => samples.call(method, args, LOOPS, 'scene-1') as Promise<T>;
  /** Pick files in the browser's dialog, then import what it named. */
  const add = async (...files: File[]) => {
    const picking = call<string[]>('showOpenDialog', { multiSelections: true, filters: [{ name: 'Audio', extensions: ['wav'] }] });
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
    expect(input.multiple).toBe(true);
    expect(input.accept).toBe('.wav,.zip');
    Object.defineProperty(input, 'files', { value: files });
    input.dispatchEvent(new Event('change'));
    return call<{ imported: number; skipped: number; errors: string[]; samples: { id: string; duplicate: boolean }[] }>('importSamples', await picking);
  };
  return { samples, call, add, engine, warn, sources, decode, setTracks: (t: BrowserPluginTrack[]) => { tracks = t; } };
}

beforeEach(() => { localStorage.clear(); mockFiles.clear(); mockWritten.clear(); mockFull = false; });

it('lists an imported loop with the tempo in its name, else the one heard', async () => {
  const { add, call, engine } = setup();
  await add(file('groove_100bpm.wav', wav(1)), file('groove.wav', wav(2)));
  expect(engine.bpm).toHaveBeenCalledTimes(1);
  expect(await call('getSamples')).toMatchObject([
    { filename: 'groove_100bpm.wav', bpm: 100, durationSeconds: 1 }, { filename: 'groove.wav', bpm: 98, durationSeconds: 2 }]
    .sort((a, b) => a.filename.localeCompare(b.filename)));
});

it('takes the same file twice as one sample, and brings its audio back when the browser has dropped it', async () => {
  const { add, call } = setup();
  const first = await add(file('a.wav', wav(1)));
  expect((await add(file('a.wav', wav(1)))).samples).toEqual([{ ...first.samples[0], sourcePath: expect.any(String), duplicate: true }]);
  mockFiles.clear();
  expect((await add(file('a.wav', wav(1)))).samples[0].duplicate).toBe(false);
  expect(mockFiles.size).toBe(1);
  expect(await call('getSamples')).toHaveLength(1);
});

it('names a file it cannot take and keeps the others', async () => {
  const { add } = setup();
  const huge = { ...file('huge.wav', wav(1)), size: 201 * 1024 * 1024 } as File;
  const result = await add(file('ok.wav', wav(1)), huge, file('notes.wav', new Uint8Array(5)));
  expect(result).toMatchObject({ imported: 1, skipped: 2 });
  expect(result.errors[0]).toMatch(/^huge\.wav: .*200 MB/);
  expect(result.errors[1]).toMatch(/^notes\.wav: /);
});

it('a browser without room adds no sample and no track', async () => {
  const { add, call, samples } = setup();
  const { samples: [{ id }] } = await add(file('a_120bpm.wav', wav(3)));
  const fit = await call<{ id: string }>('fitSampleToScene', id);
  mockFull = true;
  await expect(samples.trackOptions(fit.id)).rejects.toMatchObject({ code: 'STORAGE_FULL' });
  const refused = await add(file('b.wav', wav(1, 0.2)));
  expect(refused.errors[0]).toMatch(/b\.wav: this browser has no room left/);
  expect(await call('getSamples')).toHaveLength(1);
});

it('a loop placed on a track keeps its fitted audio; a loop whose audio is gone is refused', async () => {
  const { add, call, samples } = setup();
  const { samples: [{ id }] } = await add(file('a_120bpm.wav', wav(3)));
  const fit = await call<{ id: string; durationSeconds: number }>('fitSampleToScene', id);
  expect(fit.durationSeconds).toBeCloseTo(4, 3);
  const { meta, contentType } = await samples.trackOptions(fit.id) as { meta: Record<string, unknown>; contentType: string };
  expect(contentType).toBe('sample');
  expect(mockFiles.has(trackAudioOf(meta)!.sha256)).toBe(true);
  expect(meta.sample).toMatchObject({ sampleId: id, fit: { bars: 2, bpm: 120 } });
  mockFiles.clear();
  await expect(samples.trackOptions(id)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
});

it('importing the file again gives a track its fitted audio back, in the storage this browser has', async () => {
  const { add, call, samples, setTracks, warn } = setup();
  const loop = file('a_120bpm.wav', wav(3));
  const { samples: [{ id }] } = await add(loop);
  const { meta } = await samples.trackOptions((await call<{ id: string }>('fitSampleToScene', id)).id) as { meta: Record<string, unknown> };
  const audio = { ...trackAudioOf(meta)!, storage: 'idb' as const };
  const track = { id: 't1', name: 'Loop', volume: 0.75, pan: 0, contentType: 'sample', meta: { ...meta, audio } } as unknown as BrowserPluginTrack;
  const fitted = await readTrackAudio(audio);

  // The song file opened in a browser that has neither the file nor the list.
  mockFiles.clear();
  localStorage.clear();
  setTracks([track]);
  await expect(readTrackAudio(audio)).rejects.toThrow('import the file again');
  expect(await call('getPluginSampleTracks')).toMatchObject([{ sample: { filename: 'a_120bpm_fit_v6_2b_120bpm.wav' } }]);
  await add(loop);
  expect(new Uint8Array(await readTrackAudio(audio))).toEqual(new Uint8Array(fitted));
  expect(warn).not.toHaveBeenCalled();
});

it('refuses a scene that is not in 4/4, as the desktop does', async () => {
  const { add, call } = setup({ bars: 2, bpm: 120, timeSignature: '3/4' });
  const { samples: [{ id }] } = await add(file('a_120bpm.wav', wav(1)));
  await expect(call('fitSampleToScene', id)).rejects.toMatchObject({ code: 'TIME_SIGNATURE_UNSUPPORTED' });
});

it('refuses a scene length a loop cannot fill', async () => {
  const { add, call } = setup({ bars: 3, bpm: 120 });
  const { samples: [{ id }] } = await add(file('a_120bpm.wav', wav(1)));
  await expect(call('fitSampleToScene', id)).rejects.toThrow('bars=3');
});

it('says so when a file can no longer give a track the audio it had', async () => {
  const { add, setTracks, warn } = setup();
  const loop = file('a_120bpm.wav', wav(3));
  const { samples: [{ id }] } = await add(loop);
  const meta = { sample: { sampleId: id, filename: 'a.wav', fit: { bars: 2, bpm: 120 } }, audio: { sha256: 'f'.repeat(64), storage: 'opfs' } };
  setTracks([{ id: 't1', name: 'Loop', volume: 0.75, pan: 0, contentType: 'sample', meta } as unknown as BrowserPluginTrack]);
  await add(loop);
  expect(warn).toHaveBeenCalledWith('Loop is still silent', expect.stringContaining('add the loop again'));
  expect(mockFiles.size).toBe(1);
});

it('a preview starts on the next bar, and one stopped while it loads never sounds', async () => {
  const { call, sources, decode } = setup();
  const path = await keepAudio(wav(1));
  await call('previewSample', path);
  expect(sources[0].start).toHaveBeenCalledWith(10.5);

  let loaded = (_: unknown): void => undefined;
  decode.mockImplementationOnce(() => new Promise(resolve => { loaded = resolve; }));
  const late = call('previewSample', path);
  await new Promise(resolve => setTimeout(resolve, 0));
  await call('stopPreview');
  loaded({});
  await late;
  expect(sources).toHaveLength(1);
  expect(sources[0].stop).toHaveBeenCalled();
});

it('names a track\'s loop by the project when the library no longer has it', async () => {
  const { call, setTracks } = setup();
  setTracks([{ id: 't1', name: 'Loop', volume: 0.75, pan: 0, contentType: 'sample', meta: { sample: { sampleId: 'gone', filename: 'old.wav' } } } as unknown as BrowserPluginTrack]);
  expect(await call('getPluginSampleTracks')).toMatchObject([{ track: { id: 't1' }, sample: { id: 'gone', filename: 'old.wav', filePath: '' } }]);
});

it('gives kept audio one path per content and reads it back', async () => {
  const path = await keepAudio(wav(1));
  expect(path).toMatch(/^browser-audio:\/\/opfs\/[a-f0-9]{64}$/);
  expect(await keepAudio(wav(1))).toBe(path);
  expect(new Uint8Array(await readAudioPath(path))).toEqual(wav(1));
  await expect(readAudioPath('/music/x/a.wav')).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
});

it('a preview waits for the next bar only while the scene plays', () => {
  const at = (positionBeats: number, playing = true) => secondsToNextBar({ playing, positionBeats, bpm: 120, beatsPerBar: 4 });
  expect(at(3)).toBeCloseTo(0.5);
  expect(at(5)).toBeCloseTo(1.5);
  expect(at(4.01)).toBe(0);
  expect(at(3, false)).toBe(0);
});

it('a loop joins the playing scene at the bar the scene is in, and says when it is over', async () => {
  // Beat 3 of 120 BPM: the next bar begins in half a second, and is the loop's second.
  expect(loopPlace({ playing: true, positionBeats: 3, bpm: 120, beatsPerBar: 4 }, 2)).toEqual({ wait: 0.5, into: 2 });
  expect(loopPlace({ playing: true, positionBeats: 7, bpm: 120, beatsPerBar: 4 }, 2)).toEqual({ wait: 0.5, into: 0 });
  expect(loopPlace({ playing: false, positionBeats: 3, bpm: 120, beatsPerBar: 4 }, 2)).toEqual({ wait: 0, into: 0 });
  const { samples, sources } = setup();
  const [first, second] = [jest.fn(), jest.fn()];
  await samples.audition(wav(4), 2, first);
  expect(sources[0].start).toHaveBeenCalledWith(10.5, 2);
  expect(sources[0]).toMatchObject({ loop: true });
  expect(first).not.toHaveBeenCalled();
  await samples.audition(wav(4), 2, second);
  expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 0]);
  samples.stop();
  expect(second).toHaveBeenCalledTimes(1);
  expect(await samples.soundTrack('Loop', wav(4))).toMatchObject({ name: 'Loop', contentType: 'audio', meta: { audio: { rate: 8000, frames: 32000, offset: 0 } } });
});

describe('the sweep of audio nothing names', () => {
  const NOW = 10 * 24 * 60 * 60 * 1000;
  const digest = (letter: string): string => letter.repeat(64);
  const put = (letter: string, ageHours: number): void => {
    mockFiles.set(digest(letter), new ArrayBuffer(100));
    mockWritten.set(digest(letter), NOW - ageHours * 60 * 60 * 1000);
  };
  let otherPage = false;
  beforeEach(() => {
    otherPage = false;
    const request = async (_name: string, options: LockOptions, run: (lock: unknown) => unknown): Promise<unknown> =>
      options.ifAvailable ? run(otherPage ? null : {}) : run({});
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
  });
  afterEach(() => { Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined }); });

  it('removes a file only when no stored text names it and it is a day old', async () => {
    put('a', 48); put('b', 48); put('c', 48); put('d', 23); put('e', 48);
    localStorage.setItem('studio:v2:someone-else:project', JSON.stringify({ audio: { sha256: digest('a') } }));
    localStorage.setItem('damaged', `{"tracks":[{"meta":{"audio":{"sha256":"${digest('b')}`);
    localStorage.setItem('list', digest('c'));
    expect(await sweepAudio(NOW)).toBe(1);
    expect([...mockFiles.keys()]).toEqual(['a', 'b', 'c', 'd'].map(digest));
  });

  it('removes nothing while another Studio page is open: its Undo may hold a deleted track', async () => {
    put('e', 48);
    otherPage = true;
    expect(await sweepAudio(NOW)).toBe(0);
    expect(mockFiles.size).toBe(1);
  });

  it('removes nothing when the storage cannot be read', async () => {
    put('e', 48);
    localStorage.setItem('project', digest('e'));
    const read = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await sweepAudio(NOW)).toBe(0);
    read.mockRestore();
    warn.mockRestore();
    expect(mockFiles.size).toBe(1);
  });
});

it('hears a tempo at the fit when the engine did not load at the import, and says so in words when it still does not', async () => {
  const { add, call, engine } = setup();
  const quiet = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  engine.bpm.mockRejectedValueOnce(new Error('the part of Studio that fits loops could not be loaded'))
    .mockRejectedValueOnce(new Error('the part of Studio that fits loops could not be loaded'));
  const { samples: [{ id }] } = await add(file('groove.wav', wav(2)));
  await expect(call('fitSampleToScene', id)).rejects.toThrow('The loop was not fitted: the part of Studio that fits loops could not be loaded.');
  await call('fitSampleToScene', id);
  expect(await call('getSamples')).toMatchObject([{ bpm: 98 }]);
  quiet.mockRestore();
});

describe('audio on a track', () => {
  const track = (audio?: unknown): BrowserPluginTrack =>
    ({ id: 't1', name: 'Take', volume: 1, pan: 0, contentType: 'midi', meta: audio ? { audio } : {} }) as unknown as BrowserPluginTrack;

  it('names the kept file with its rate and length, and a place in frames of that rate', async () => {
    const { samples, setTracks, call } = setup();
    setTracks([track()]);
    const path = await keepAudio(wav(1));
    const change = await samples.clipChange(LOOPS, 'scene-1', ['t1', path, 0.25]);
    expect(change).toStrictEqual({ contentType: 'audio', meta: { audio: { sha256: path.split('/').pop(), storage: 'opfs', rate: 8000, frames: 8000, offset: 2000 }, sample: undefined, cuePoints: undefined } });
    expect(await call('getAudioFileInfo', path)).toEqual({ durationSeconds: 1, sampleRate: 8000, channels: 1 });
    expect(new Uint8Array(await call<ArrayBuffer>('getAudioFileBytes', path))).toEqual(wav(1));
  });

  it('drops a damaged place when a song file is opened, and keeps the sound', () => {
    const file = { sha256: 'a'.repeat(64), storage: 'opfs' };
    const good = { ...file, rate: 8000, frames: 100, offset: -99 };
    expect(openedAudio(file)).toBe(file);
    expect(openedAudio(good)).toBe(good);
    for (const bad of [{ offset: -100 }, { offset: 1.5 }, { offset: '4' }, { rate: 0 }, { rate: 768_001 }, { rate: undefined }, { frames: 0 }, { frames: undefined }]) {
      expect(openedAudio({ ...good, ...bad })).toEqual(file);
    }
    expect(openedAudio('nothing')).toBe('nothing');
  });

  it('moves it by whole frames, never past its end, and refuses what it cannot do', async () => {
    const { samples, setTracks, call } = setup();
    const [storage, sha256] = (await keepAudio(wav(1))).slice('browser-audio://'.length).split('/');
    setTracks([track({ sha256, storage })]);
    expect(await call('getAudioOffsetSamples', 't1')).toBe(0);
    expect(await samples.offsetChange(LOOPS, 'scene-1', ['t1', 0])).toBeNull();
    expect(await samples.offsetChange(LOOPS, 'scene-1', ['t1', -7999])).toEqual({ meta: { audio: { sha256, storage, rate: 8000, frames: 8000, offset: -7999 } } });
    await expect(samples.offsetChange(LOOPS, 'scene-1', ['t1', -8000])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(samples.offsetChange(LOOPS, 'scene-1', ['t1', 1.5])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(samples.clipChange(LOOPS, 'scene-1', ['t1', 'gone.wav'])).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    await expect(samples.clipChange(LOOPS, 'scene-1', ['t1', 'x', NaN])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(samples.clipChange(LOOPS, 'scene-1', ['other', 'x'])).rejects.toMatchObject({ code: 'TRACK_NOT_FOUND' });
    setTracks([track()]);
    await expect(samples.offsetChange(LOOPS, 'scene-1', ['t1', 5])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

it('an effect on a loop is placed as made, fits its scene as it is, and comes back with the file', async () => {
  const { add, call, samples, setTracks, warn } = setup();
  const loop = file('a_120bpm.wav', wav(3));
  const { samples: [{ id }] } = await add(loop);
  const spec = { effect: 'stutter', bars: 2, bpm: 120 };
  const made = await call<{ id: string; filename: string; durationSeconds: number }>('renderSampleEffect', id, spec);
  expect(made).toMatchObject({ filename: 'a_120bpm_stutter.wav', durationSeconds: 4, bpm: 120 });
  expect(await call('fitSampleToScene', made.id)).toEqual(made);
  const { meta } = await samples.trackOptions(made.id) as { meta: Record<string, unknown> };
  expect(meta.sample).toMatchObject({ sampleId: id, effect: spec });
  const audio = trackAudioOf(meta)!;
  const sound = new Uint8Array(await readTrackAudio(audio));
  mockFiles.clear();
  setTracks([{ id: 't1', name: 'Loop', volume: 0.75, pan: 0, contentType: 'sample', meta } as unknown as BrowserPluginTrack]);
  await add(loop);
  expect(new Uint8Array(await readTrackAudio(audio))).toEqual(sound);
  expect(warn).not.toHaveBeenCalled();
});

it('refuses an effect it does not know and a loop that is not there', async () => {
  const { add, call } = setup();
  const { samples: [{ id }] } = await add(file('a_120bpm.wav', wav(3)));
  await expect(call('renderSampleEffect', id, { effect: 'melt', bars: 2, bpm: 120 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  await expect(call('renderSampleEffect', 'gone', { effect: 'delay', bars: 2, bpm: 120 })).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
});

it('a trim cuts its own file out of the raw one, and shifts the cue points', async () => {
  const { samples, setTracks, call } = setup();
  const path = await keepAudio(wav(1));
  const held: { meta: Record<string, unknown> } = { meta: {} };
  const track = () => setTracks([{ id: 't1', pluginId: LOOPS, sceneId: 'scene-1', name: 'x', meta: held.meta } as unknown as BrowserPluginTrack]);
  const edit = async (method: string, ...args: unknown[]) => {
    const made = await samples.clipEdit(method, LOOPS, 'scene-1', ['t1', ...args]);
    held.meta = { ...held.meta, ...(made.change.meta as Record<string, unknown>) };
    track();
    return made;
  };
  track();
  const cues = { schema: 1, sample_rate: 8000, detected_bpm: null, downbeat_sample: 100, beats: [100, 2100, 4100], detected_at: 'x' };
  await expect(edit('setCuePoints', cues)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  await expect(edit('commitTrimWindow', 0, 10)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect((await edit('setRawAudioFilePath', path)).label).toBeUndefined();
  await edit('setRawCuePoints', cues);
  for (const [from, length] of [[-1, 5], [0, 0], [0.5, 5], [1, 8000]]) {
    await expect(edit('commitTrimWindow', from, length)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  }
  const { answer, label } = await edit('commitTrimWindow', 2000, 3000);
  expect(label).toBe('Trim audio');
  expect(answer!.cuePoints).toMatchObject({ beats: [100, 2100], downbeat_sample: 100 });
  const cut = new Uint8Array(await call<ArrayBuffer>('getAudioFileBytes', answer!.filePath));
  expect(cut.slice(44)).toEqual(wav(1).slice(44 + 4000, 44 + 10000));
  expect(await call('getRawAudioFilePath', 't1')).toBe(path);
  expect(await call('getTrimWindow', 't1')).toEqual({ start_sample: 2000, duration_samples: 3000 });
  await edit('setTrimWindow', null);
  expect(await call('getTrimWindow', 't1')).toBeNull();
});
