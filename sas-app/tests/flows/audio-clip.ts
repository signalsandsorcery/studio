import { expect, type Page } from '@playwright/test';
import { deck, pulseLoop, type SampleHost } from './sample-track';
import { apiReady, project, type Studio } from './studio-page';

const LOOPS = '@signalsandsorcery/loops';
type Api = Studio & { electronAPI: {
  deck: { getPhase(id: string): Promise<{ data?: { phase: number } }> };
  undo: { undo(): Promise<unknown> };
} };

/** A call of the panels' host, in the open scene. A refusal answers its code. */
async function call<T>(page: Page, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(async ({ plugin, method, args }) => {
    const api = (window as unknown as Api).electronAPI;
    const scene = (await api.projectBinding.getCurrentProject()).project.active_scene_id;
    const reply = await api.pluginHost.invoke(plugin, method, args, scene) as Record<string, { code?: string }> | null;
    const refused = reply && typeof reply === 'object' && !Array.isArray(reply)
      ? Object.values(reply).find(v => v && typeof v === 'object' && typeof v.code === 'string') : undefined;
    return refused ? { refused: refused.code } : reply;
  }, { plugin: LOOPS, method, args }) as Promise<T>;
}

/** For each half bar of a four-bar scene, whether the track sounds there. Two rounds, each reading kept 60 ms. */
async function rhythm(page: Page, track: string, bar: number): Promise<string> {
  const loud: number[] = Array(8).fill(0);
  const read: number[] = Array(8).fill(0);
  const values = await page.evaluate(async ({ plugin, track, ms }) => {
    const api = (window as unknown as Api).electronAPI;
    const scene = (await api.projectBinding.getCurrentProject()).project.active_scene_id;
    const out: { beat: number; db: number }[] = [];
    const start = performance.now();
    while (performance.now() - start < ms) {
      const [at, levels] = await Promise.all([
        api.deck.getPhase('loop-a'),
        api.pluginHost.invoke(plugin, 'getTrackLevels', [], scene) as Promise<{ trackId: string; peakDb: number }[]>,
      ]);
      out.push({ beat: (at.data?.phase ?? 0) * 16, db: levels.find(l => l.trackId === track)?.peakDb ?? -120 });
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return out;
  }, { plugin: LOOPS, track, ms: bar * 8000 });
  values.forEach(({ beat, db }, i) => {
    // The middle of each half bar: the edges carry the meter's and the output's delay.
    const into = (beat % 2) / 2;
    if (into < 0.4 || into > 0.9) return;
    read[Math.floor(beat / 2)]++;
    if (Math.max(db, values[i - 1]?.db ?? -120, values[i - 2]?.db ?? -120) > -30) loud[Math.floor(beat / 2)]++;
  });
  expect(read.every(n => n > 3), `readings in every half bar: ${read}`).toBe(true);
  return loud.map((n, i) => (n / read[i] > 0.5 ? 'x' : '-')).join('');
}

/**
 * A panel puts a file on its track: it sounds from the scene's start, can be moved by samples, is saved and is one Undo
 * step. The file holds one bar that sounds for its first half. Start from a new project with a four-bar scene.
 */
export async function exerciseAudioClip(page: Page, host: Pick<SampleHost, 'answerDialog'>): Promise<void> {
  const { tempo } = await project(page);
  const bar = 240 / tempo;
  const rate = 44100;
  const barFrames = Math.round(bar * rate);
  let picked!: Promise<string[] | null>;
  await host.answerDialog([{ name: 'take.wav', bytes: pulseLoop(tempo, 1, 440, rate) }], async () => {
    picked = call(page, 'showOpenDialog', { filters: [{ name: 'Audio', extensions: ['wav'] }] });
  });
  const [file] = (await picked)!;
  expect(await call(page, 'getAudioFileInfo', file)).toMatchObject({ sampleRate: rate, channels: 2, durationSeconds: expect.closeTo(bar, 2) });

  const { id } = await call<{ id: string }>(page, 'createTrack', { name: 'Take 1' });
  await call(page, 'writeAudioClip', id, file);
  expect(await call(page, 'getAudioOffsetSamples', id)).toBe(0);
  await deck(page, 'play');
  await expect.poll(() => rhythm(page, id, bar), { message: 'it sounds in the first half of bar one', timeout: 60000 }).toBe('x-------');
  await call(page, 'setAudioOffsetSamples', id, 2 * barFrames);
  await expect.poll(() => rhythm(page, id, bar), { message: 'two bars later', timeout: 60000 }).toBe('----x---');
  await call(page, 'setAudioOffsetSamples', id, -Math.round(barFrames / 2));
  await expect.poll(() => rhythm(page, id, bar), { message: 'half a bar earlier: the sounding half is skipped', timeout: 60000 }).toBe('--------');
  await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo());
  expect(await call(page, 'getAudioOffsetSamples', id), 'one Undo takes the last move back').toBe(2 * barFrames);
  await deck(page, 'stop');

  expect(await call(page, 'setAudioOffsetSamples', id, -barFrames - 1)).toEqual({ refused: 'VALIDATION_ERROR' });
  expect(await call(page, 'writeAudioClip', id, 'no-such-file.wav')).toEqual({ refused: 'FILE_NOT_FOUND' });

  await page.reload();
  await apiReady(page);
  expect(await call(page, 'getAudioOffsetSamples', id), 'saved').toBe(2 * barFrames);
  await deck(page, 'play');
  await expect.poll(() => rhythm(page, id, bar), { message: 'and heard there after a reload', timeout: 60000 }).toBe('----x---');
  await deck(page, 'stop');
}

/** A trim is heard: it starts and ends where the window does, is saved with its cue points and is one Undo step. The raw file sounds in the first half of each of its two bars. */
export async function exerciseTrim(page: Page, host: Pick<SampleHost, 'answerDialog'>): Promise<void> {
  const { tempo } = await project(page);
  const bar = 240 / tempo;
  const rate = 44100;
  const half = Math.round((bar * rate) / 2);
  let picked!: Promise<string[] | null>;
  await host.answerDialog([{ name: 'raw.wav', bytes: pulseLoop(tempo, 2, 440, rate) }], async () => {
    picked = call(page, 'showOpenDialog', { filters: [{ name: 'Audio', extensions: ['wav'] }] });
  });
  const [file] = (await picked)!;
  const { id } = await call<{ id: string }>(page, 'createTrack', { name: 'Texture' });
  const cues = { schema: 1, sample_rate: rate, detected_bpm: tempo, downbeat_sample: 0, beats: [0, half, 2 * half, 3 * half], detected_at: '2026-12-23T00:00:00.000Z' };
  expect(await call(page, 'commitTrimWindow', id, 0, half), 'no raw file yet').toEqual({ refused: 'VALIDATION_ERROR' });
  await call(page, 'writeAudioClip', id, file);
  await call(page, 'setCuePoints', id, cues);
  await call(page, 'setRawAudioFilePath', id, file);
  await call(page, 'setRawCuePoints', id, cues);
  expect(await call(page, 'getTrimWindow', id)).toBeNull();
  expect(await call(page, 'getRawCuePoints', id)).toEqual(cues);
  await deck(page, 'play');
  await expect.poll(() => rhythm(page, id, bar), { message: 'the whole file', timeout: 60000 }).toBe('x-x-----');
  // From the middle of bar one, two half bars: silence, then the sound of bar two.
  await call(page, 'commitTrimWindow', id, half, 2 * half);
  await expect.poll(() => rhythm(page, id, bar), { message: 'the window', timeout: 60000 }).toBe('-x------');
  expect(await call(page, 'getCuePoints', id)).toMatchObject({ downbeat_sample: 0, beats: [0, half] });
  // Trimmed again, it is still cut from the raw file.
  await call(page, 'commitTrimWindow', id, 0, half);
  await expect.poll(() => rhythm(page, id, bar), { message: 'another window', timeout: 60000 }).toBe('x-------');
  await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo());
  await expect.poll(() => rhythm(page, id, bar), { message: 'one Undo', timeout: 60000 }).toBe('-x------');
  await deck(page, 'stop');
  // Moved, trimmed and moved again in one moment: the last move is of the trimmed clip.
  const sound = () => page.evaluate(async ({ plugin, id }) => {
    const host = (window as unknown as Api).electronAPI.pluginHost;
    const [track] = (await host.invoke(plugin, 'getPluginSampleTracks', [])) as { id: string }[];
    return JSON.stringify([id, track]);
  }, { plugin: LOOPS, id });
  const before = await sound();
  await page.evaluate(({ plugin, id, half }) => {
    const host = (window as unknown as Api).electronAPI.pluginHost;
    return Promise.all([
      host.invoke(plugin, 'setAudioOffsetSamples', [id, 500]),
      host.invoke(plugin, 'commitTrimWindow', [id, 0, half]),
      host.invoke(plugin, 'setAudioOffsetSamples', [id, 700]),
    ]);
  }, { plugin: LOOPS, id, half });
  expect(await call(page, 'getAudioOffsetSamples', id)).toBe(700);
  expect(await call(page, 'getTrimWindow', id)).toEqual({ start_sample: 0, duration_samples: half });
  expect(await call(page, 'setAudioOffsetSamples', id, -half), 'the clip is the short one').toEqual({ refused: 'VALIDATION_ERROR' });
  for (let i = 0; i < 3; i += 1) await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo());
  expect(await sound(), 'three Undo steps').toBe(before);
  expect(await call(page, 'commitTrimWindow', id, 3 * half, 4 * half), 'past the end').toEqual({ refused: 'VALIDATION_ERROR' });
  // A window that is only drawn moves nothing.
  await call(page, 'setTrimWindow', id, { start_sample: 5, duration_samples: 6 });
  expect(await call(page, 'listSceneAudioTracks')).toEqual([{ dbId: id, name: 'Texture', kind: 'audio', pluginId: LOOPS }]);
  await page.reload();
  await apiReady(page);
  expect(await call(page, 'getTrimWindow', id), 'saved').toEqual({ start_sample: 5, duration_samples: 6 });
  expect(await call(page, 'getRawCuePoints', id)).toEqual(cues);
  expect(await call(page, 'getCuePoints', id)).toMatchObject({ beats: [0, half] });
  expect(await call(page, 'getRawAudioFilePath', id)).toEqual(expect.any(String));
  await deck(page, 'play');
  await expect.poll(() => rhythm(page, id, bar), { message: 'and heard after a reload', timeout: 60000 }).toBe('-x------');
  await deck(page, 'stop');
}
