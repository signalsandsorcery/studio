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
