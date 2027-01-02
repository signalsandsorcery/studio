/** The song as a file on Web: its tail, its report, and the job the dialog follows. The sound is tests/e2e-web/song-export.spec.ts. */
import { describe, expect, it, jest } from '@jest/globals';
import { parseWavHeader } from '../../../shared/audio/loop-wav';
import { readExportSummary } from '../../components/arranger/arrangement-export-form';
import type { BrowserProjectState } from '../browserProjectPersistence';
import { BrowserSongExport, fadeAtLimit, measureSong, wavParts, withTail, type MadeExport, type SongSound } from '../browserSongExport';
import type { SongPlan } from '../browserSongMix';

const RATE = 48_000;
const buffer = (frames: number, set: (left: Float32Array, right: Float32Array) => void = () => undefined): AudioBuffer => {
  const channels = [new Float32Array(frames), new Float32Array(frames)];
  set(channels[0], channels[1]);
  return { length: frames, sampleRate: RATE, numberOfChannels: 2, getChannelData: (c: number) => channels[c] } as unknown as AudioBuffer;
};
const project = { projectId: 'p', scenes: {}, activeSceneId: null, updatedAt: '' } as BrowserProjectState;
const catalog = { scenes: [], tracks: [] };
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('the tail of the song', () => {
  const at = (frame: number, value: number) => withTail(buffer(12 * RATE, (_, right) => { right[frame] = value; }), 100, RATE);
  it('lasts until nothing is heard any more, on either side', () => {
    expect(at(100 + 3 * RATE, 0.001)).toBe(3 * RATE + 1);
    expect(at(100 + 3 * RATE, 10 ** (-91 / 20))).toBe(RATE);
  });
  it('never cuts into the song, and is never longer than ten seconds', () => {
    expect(at(200, 0.5)).toBe(RATE);
    expect(withTail(buffer(12 * RATE, (left) => left.fill(0.1)), 100, RATE)).toBe(11 * RATE);
  });
});

describe('a sound at the limit of the tail', () => {
  const ended = (frames: number) => {
    const audio = buffer(12 * RATE, (left, right) => { left.fill(0.5); right.fill(-0.5); });
    fadeAtLimit(audio, 100, RATE, frames);
    return [audio.getChannelData(0), audio.getChannelData(1)];
  };
  it('fades to nothing over its last quarter of a second', () => {
    const frames = 11 * RATE;
    for (const [side, full] of [[0, 0.5], [1, -0.5]] as const) {
      const sound = ended(frames)[side];
      expect(sound[100 + frames - 1]).toBeCloseTo(0, 6);
      expect(sound[100 + frames - RATE / 8]).toBeCloseTo(full / 2, 3);
      expect(sound[100 + frames - RATE / 4 - 1]).toBe(full);
    }
  });
  it('is left as it is when it ends before', () => {
    expect(ended(11 * RATE - 1)[0].every((x) => x === 0.5)).toBe(true);
  });
});

it('the report is of the file, not of what the effects held back before it', () => {
  const audio = buffer(1000, (left, right) => { left[5] = 1; left[500] = -0.5; right[500] = -0.5; });
  expect(measureSong({ audio, from: 10, frames: 900 })).toEqual({ peakDbfs: 20 * Math.log10(0.5), mono: true });
  expect(measureSong({ audio, from: 0, frames: 900 }).mono).toBe(false);
  expect(measureSong({ audio, from: 600, frames: 100 }).peakDbfs).toBeNull();
});

/** A song of two panels, 1000 frames long: what each plays, and what is heard of both. */
const LOW = '@signalsandsorcery/bass-generator';
const LOOPS = '@signalsandsorcery/loops';
const FRAMES = 1000;
const plan = {
  frames: FRAMES, sampleRate: RATE, lowered: { silentStems: ['muted'] },
  layers: [{ id: 'low', pluginId: LOW }, { id: 'loop', pluginId: LOOPS }, { id: 'muted', pluginId: '@signalsandsorcery/drum-generator' }].map((track) => ({ track, runs: [] })),
} as unknown as SongPlan;
const LEVEL: Record<string, number> = { [LOW]: 0.5, [LOOPS]: 0.25 };
const playedBy = ({ layers }: SongPlan): SongSound => {
  const level = layers.reduce((sum, { track }) => sum + (LEVEL[track.pluginId] ?? 0), 0);
  return { audio: buffer(FRAMES + 10 * RATE, (left) => { left.fill(level, 500, 501); }), from: 0, frames: FRAMES };
};

describe('an export', () => {
  const open = (sound: typeof playedBy = playedBy) => {
    let finish: () => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    const asked: { panels: string[]; tail: number | null }[] = [];
    let signal: AbortSignal | undefined;
    const render = (played: SongPlan, tail: number | null, stop: AbortSignal, progress: (share: number, message: string) => void): Promise<SongSound> => {
      signal = stop;
      asked.push({ panels: played.layers.map(({ track }) => track.pluginId), tail });
      if (asked.length > 1) return Promise.resolve(sound(played));
      progress(0.4, 'part 1 of 2');
      return new Promise<SongSound>((resolve, reject) => { finish = () => resolve(sound(played)); fail = reject; });
    };
    const give = jest.fn<(made: MadeExport) => void>();
    const jobs = new BrowserSongExport(render, give, () => plan);
    const start = (params = {}) => jobs.begin(project, catalog as never, 120, { name: 'My song Bounce', outputs: ['mix'], ...params });
    const status = async (jobId: unknown) => (await jobs.run('get_job_status', { jobId })).changes;
    const whole = async (params: object) => {
      const jobId = start(params).changes?.jobId;
      finish();
      for (let i = 0; i < 50 && jobs.runningId(); i += 1) await settle();
      const { changes } = await jobs.run('wait_for_job', { jobId });
      return { changes, summary: readExportSummary(changes?.result) };
    };
    return { jobs, asked, give, start, status, whole, finish: () => finish(), fail: (error: Error) => fail(error), aborted: () => signal?.aborted };
  };
  const bytesOf = ({ parts }: MadeExport): Uint8Array => Uint8Array.from((parts as Uint8Array[]).flatMap((part) => [...part]));

  it('of the Mix is followed by its job, gives one float file, and reports what is in it', async () => {
    const { jobs, give, start, status, finish } = open();
    const { success, changes } = start();
    expect(success).toBe(true);
    expect(jobs.runningId()).toBe(changes?.jobId);
    expect(await status(changes?.jobId)).toMatchObject({ status: 'running', progress: expect.closeTo(39.6), progressMessage: 'Mixing the song: part 1 of 2' });
    expect(start()).toMatchObject({ success: false, error: expect.stringContaining('running already') });
    finish();
    for (let i = 0; i < 50 && jobs.runningId(); i += 1) await settle();
    const [made] = give.mock.calls[0];
    expect(made).toMatchObject({ name: 'My song Bounce.wav', type: 'audio/wav' });
    const bytes = bytesOf(made);
    expect(parseWavHeader(bytes)).toMatchObject({ audioFormat: 3, channels: 2, sampleRate: RATE, bitsPerSample: 32, dataSize: FRAMES * 8 });
    expect(new DataView(bytes.buffer).getFloat32(44 + 500 * 8, true)).toBe(0.75);
    const done = await jobs.run('wait_for_job', { jobId: changes?.jobId });
    expect(done.changes).toMatchObject({ status: 'completed', progress: 100 });
    expect(readExportSummary(done.changes?.result)).toMatchObject({ files: [{ kind: 'mix', label: made.name, bitDepth: 32 }], lengthSeconds: FRAMES / RATE, monoContent: false });
    expect(jobs.runningId()).toBeNull();
  });

  it('of the stems has one for each panel that is heard, as long as the Mix, and they add up to it', async () => {
    const { whole, asked, give } = open();
    const { summary } = await whole({ outputs: ['mix', 'stems'], stemBitDepth: 24 });
    expect(asked).toEqual([
      { panels: [LOW, LOOPS, '@signalsandsorcery/drum-generator'], tail: null },
      { panels: [LOW], tail: 10 }, { panels: [LOOPS], tail: 10 },
    ]);
    expect(give.mock.calls[0][0]).toMatchObject({ name: 'My song Bounce.zip', type: 'application/zip' });
    expect(summary?.files.map(({ path, kind, bitDepth }) => [path, kind, bitDepth])).toEqual([
      ['My song Bounce Mix.wav', 'mix', 32], ['My song Bounce Bass.wav', 'stem', 24], ['My song Bounce Loops.wav', 'stem', 24],
    ]);
    expect(summary?.nullTest).toMatchObject({ pass: true, residualPeakDbfs: null });
    expect(summary?.warnings).toEqual([]);
  });

  it('says when the stems do not add up to the Mix, and when one is too loud for its file', async () => {
    const { whole } = open((played) => {
      const made = playedBy(played);
      if (played.layers.length === 1) made.audio.getChannelData(1)[7] = -1.5;
      return made;
    });
    const { summary } = await whole({ outputs: ['mix', 'stems'], stemBitDepth: 24 });
    expect(summary?.nullTest).toMatchObject({ pass: false, residualPeakDbfs: expect.closeTo(20 * Math.log10(3), 3) });
    expect(summary?.warnings).toEqual([
      expect.stringMatching(/^STEM_CLIPPED: Bass goes 3\.5 dB over/), expect.stringMatching(/^STEM_CLIPPED: Loops/), expect.stringMatching(/^NULL_TEST_FAILED/),
    ]);
  });

  it('whose master cannot be made gives nothing at all', async () => {
    const { whole, give } = open();
    const { changes } = await whole({ outputs: ['mix', 'master'] });
    // Two hundredths of a second are too short to have a loudness.
    expect(changes).toMatchObject({ status: 'failed', error: expect.stringContaining('nothing to master') });
    expect(give).not.toHaveBeenCalled();
  });

  it('that is cancelled writes nothing, even when its sound comes later', async () => {
    const { jobs, give, start, status, finish, aborted } = open();
    const jobId = start().changes?.jobId;
    expect(jobs.cancel('another').success).toBe(false);
    expect(jobs.cancel().success).toBe(true);
    expect(aborted()).toBe(true);
    finish();
    await settle();
    expect(give).not.toHaveBeenCalled();
    expect(await status(jobId)).toMatchObject({ status: 'cancelled', error: expect.stringMatching(/^CANCELLED/) });
  });

  it('that cannot be made says why', async () => {
    const { start, status, fail } = open();
    const jobId = start().changes?.jobId;
    fail(Error('Lead: the file is not here'));
    await settle();
    expect(await status(jobId)).toMatchObject({ status: 'failed', error: 'Lead: the file is not here' });
    expect((await status('none'))).toBeUndefined();
  });

  it('refuses what it cannot make, with the reason', () => {
    const { asked, start, jobs } = open();
    const why = (params: object) => start(params).error;
    expect(why({ outputs: ['mix', 'editableStems'] })).toContain('desktop app');
    expect(why({ outputs: [] })).toContain('at least one');
    expect(why({ tail: 31 })).toContain('tail');
    expect(why({ outputs: ['master'], preset: 'custom', targetLufs: 0 })).toContain('LUFS');
    expect(why({ outputs: ['master'], preset: 'loud', targetLufs: -8 })).toContain('custom');
    expect(why({ sampleRate: 44100 })).toContain('master');
    expect(asked).toEqual([]);
    start({ tail: 2 });
    expect(asked[0].tail).toBe(2);
    jobs.cancel();
  });
});

it('a file of 16 or 24 bits holds nothing over full scale', () => {
  const [head, data] = wavParts([Float32Array.of(1.5, -1.5, 0.5), Float32Array.of(0, -0.5, 1)], 24, 44100);
  expect(parseWavHeader(Uint8Array.from([...head, ...data]))).toMatchObject({ audioFormat: 1, sampleRate: 44100, bitsPerSample: 24, dataSize: 18 });
  expect([...data]).toEqual([255, 255, 127, 0, 0, 0, 0, 0, 128, 0, 0, 192, 0, 0, 64, 255, 255, 127]);
  expect(() => wavParts([Float32Array.of(NaN), Float32Array.of(0)], 32, RATE)).toThrow('cannot be written');
});

describe('playable .sasplay export on Web', () => {
  it('writes a standalone .sasplay archive with application/vnd.sasplay MIME type', async () => {
    const fakeBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    const render = jest.fn<typeof import('../browserSongExport').renderSong>();
    const give = jest.fn<(made: MadeExport) => void>();
    const makeSasplay = jest.fn(async () => ({ bytes: fakeBytes, scenes: 2, large: true, frames: 96_000, transitions: 1 }));
    const jobs = new BrowserSongExport(render, give, () => plan, makeSasplay);
    const { success, changes } = jobs.begin(project, catalog as never, 120, { name: 'Mobile Jam', outputs: ['sasplay'] });
    expect(success).toBe(true);
    for (let i = 0; i < 50 && jobs.runningId(); i += 1) await settle();
    expect(render).not.toHaveBeenCalled();
    expect(makeSasplay).toHaveBeenCalledTimes(1);
    const [made] = give.mock.calls[0];
    expect(made.name).toBe('Mobile Jam.sasplay');
    expect(made.type).toBe('application/vnd.sasplay');
    const done = await jobs.run('wait_for_job', { jobId: changes?.jobId });
    expect(done.changes).toMatchObject({ status: 'completed', progress: 100 });
    expect(done.changes).toMatchObject({ result: { changes: { sasplay: { scenes: 2, large: true, transitions: 1 } } } });
    expect(readExportSummary(done.changes?.result)?.files).toEqual([
      { kind: 'sasplay', label: 'Playable song', path: 'Mobile Jam.sasplay', bitDepth: 16, sampleRate: RATE, peakDbfs: null },
    ]);
  });

  it('bundles .sasplay inside the zip when exported alongside mix WAV', async () => {
    const fakeBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7, 6]);
    const render = async () => playedBy(plan);
    const give = jest.fn<(made: MadeExport) => void>();
    const makeSasplay = jest.fn(async () => ({ bytes: fakeBytes, scenes: 2, large: false, frames: FRAMES, transitions: 0 }));
    const jobs = new BrowserSongExport(render, give, () => plan, makeSasplay);
    const { changes } = jobs.begin(project, catalog as never, 120, { name: 'Bundle', outputs: ['mix', 'sasplay'] });
    for (let i = 0; i < 50 && jobs.runningId(); i += 1) await settle();
    const [made] = give.mock.calls[0];
    expect(made.name).toBe('Bundle.zip');
    expect(made.type).toBe('application/zip');
    const done = await jobs.run('wait_for_job', { jobId: changes?.jobId });
    expect(readExportSummary(done.changes?.result)?.files.map((f) => f.kind)).toEqual(['mix', 'sasplay']);
  });
});
