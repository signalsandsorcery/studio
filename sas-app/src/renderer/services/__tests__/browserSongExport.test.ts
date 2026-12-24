/** The song as a file on Web: its tail, its report, and the job the dialog follows. The sound is tests/e2e-web/song-export.spec.ts. */
import { describe, expect, it, jest } from '@jest/globals';
import { parseWavHeader } from '../../../shared/audio/loop-wav';
import { readExportSummary } from '../../components/arranger/arrangement-export-form';
import type { BrowserProjectState } from '../browserProjectPersistence';
import { BrowserSongExport, fadeAtLimit, measureSong, withTail, type SongSound } from '../browserSongExport';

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

describe('an export', () => {
  const open = () => {
    let finish: (sound: SongSound) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    let signal: AbortSignal | undefined;
    const render = jest.fn((...args: unknown[]) => {
      signal = args[4] as AbortSignal;
      (args[5] as (percent: () => number, message: string) => void)(() => 40, 'Mixing the song');
      return new Promise<SongSound>((resolve, reject) => { finish = resolve; fail = reject; });
    });
    const give = jest.fn<(name: string, bytes: ArrayBuffer) => void>();
    const jobs = new BrowserSongExport(render as never, give);
    const start = (params = {}) => jobs.begin(project, catalog as never, 120, { name: 'My song Bounce', ...params });
    const status = async (jobId: unknown) => (await jobs.run('get_job_status', { jobId })).changes;
    return { jobs, render, give, start, status, finish: (sound: SongSound) => finish(sound), fail: (error: Error) => fail(error), aborted: () => signal?.aborted };
  };
  const sound = { audio: buffer(1000, (left) => { left[500] = 0.5; }), from: 100, frames: 800 };

  it('is followed by its job, gives one float file, and reports what is in it', async () => {
    const { jobs, give, start, status, finish } = open();
    const { success, changes } = start();
    expect(success).toBe(true);
    expect(jobs.runningId()).toBe(changes?.jobId);
    expect(await status(changes?.jobId)).toMatchObject({ status: 'running', progress: 40, progressMessage: 'Mixing the song' });
    expect(start()).toMatchObject({ success: false, error: expect.stringContaining('running already') });
    finish(sound);
    await settle();
    const [name, bytes] = give.mock.calls[0];
    expect(name).toBe('My song Bounce.wav');
    expect(parseWavHeader(new Uint8Array(bytes))).toMatchObject({ audioFormat: 3, channels: 2, sampleRate: RATE, bitsPerSample: 32, dataSize: 800 * 8 });
    expect(new DataView(bytes).getFloat32(44 + 400 * 8, true)).toBe(0.5);
    const done = await jobs.run('wait_for_job', { jobId: changes?.jobId });
    expect(done.changes).toMatchObject({ status: 'completed', progress: 100 });
    expect(readExportSummary(done.changes?.result)).toMatchObject({ files: [{ kind: 'mix', label: name, bitDepth: 32 }], lengthSeconds: 800 / RATE, monoContent: false });
    expect(jobs.runningId()).toBeNull();
  });

  it('that is cancelled writes nothing, even when its sound comes later', async () => {
    const { jobs, give, start, status, finish, aborted } = open();
    const jobId = start().changes?.jobId;
    expect(jobs.cancel('another').success).toBe(false);
    expect(jobs.cancel().success).toBe(true);
    expect(aborted()).toBe(true);
    finish(sound);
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

  it('is the Mix, with a tail of the asked length', () => {
    const { render, start, jobs } = open();
    expect(start({ outputs: ['mix', 'master'] })).toMatchObject({ success: false, error: expect.stringContaining('desktop app') });
    expect(start({ tail: 31 }).success).toBe(false);
    start({ outputs: ['mix'], tail: 2 });
    expect(render.mock.calls[0][3]).toBe(2);
    jobs.cancel();
    start();
    expect(render.mock.calls[1][3]).toBeNull();
  });
});
