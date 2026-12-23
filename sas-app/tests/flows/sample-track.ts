import { expect, type Page } from '@playwright/test';
import { buildWav, encodeSamples } from '../../src/shared/audio/loop-wav';
import { apiReady, loadedOnce, openPanel, project, type Studio } from './studio-page';

const LOOPS = '@signalsandsorcery/loops';

export interface PickedFile { name: string; bytes: Buffer }

/** How one host answers the file dialog. The flow presses the panel's own button. */
export interface SampleHost {
  answerDialog(files: PickedFile[], press: () => Promise<void>): Promise<void>;
  /** Whether the picker lists the loops brought in. Desktop's lists only sample packs: a loop is in its project. */
  listsImports: boolean;
}

type Api = Studio & { electronAPI: {
  deck: { play(deck: string): Promise<{ success: boolean; error?: string }>; stop(deck: string): Promise<{ success: boolean }> };
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number }> };
  undo: { undo(): Promise<unknown>; redo(): Promise<unknown> };
} };

/** Bars of a tone for their first half and silence for the second, so a bar's length can be heard. */
export function pulseLoop(bpm: number, bars: number, hz: number, rate = 44100): Buffer {
  const frames = Math.round((bars * 240 * rate) / bpm);
  const bar = (240 * rate) / bpm;
  const samples = new Float64Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const into = (i % bar) / bar;
    const level = into < 0.5 ? 0.5 * Math.min(1, into * 200, (0.5 - into) * 200) : 0;
    samples[2 * i] = samples[2 * i + 1] = level * Math.sin((2 * Math.PI * hz * i) / rate);
  }
  const fmt = {
    audioFormat: 1, channels: 2, sampleRate: rate, byteRate: rate * 4, blockAlign: 4, bitsPerSample: 16,
    dataStart: 44, dataSize: samples.length * 2, fmtChunkSize: 16,
  };
  return Buffer.from(buildWav(fmt, encodeSamples(samples, fmt)));
}

/** What a level does for `ms`: its loudest reading in dB, and the seconds between the starts of its tones. */
export async function listen(page: Page, what: 'master' | { track: string }, ms: number): Promise<{ peakDb: number; quietDb: number; period: number | null }> {
  return page.evaluate(async ({ what, ms, LOOPS }) => {
    const api = (window as unknown as Api).electronAPI;
    const scene = (await api.projectBinding.getCurrentProject()).project.active_scene_id;
    const read = async (): Promise<number> => {
      if (what === 'master') {
        const { leftDb, rightDb } = await api.masterMonitor.getLevels();
        return Math.max(leftDb, rightDb);
      }
      const levels = await api.pluginHost.invoke(LOOPS, 'getTrackLevels', [], scene) as { trackId: string; peakDb: number }[];
      return levels.find(l => l.trackId === what.track)?.peakDb ?? -120;
    };
    const raw: { at: number; db: number }[] = [];
    const start = performance.now();
    while (performance.now() - start < ms) {
      raw.push({ at: performance.now(), db: await read() });
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    // Desktop's meter is emptied by each reader, so the page's own meter leaves holes: keep a reading for 70 ms.
    const values = raw.map(({ at }) => ({ at, db: Math.max(...raw.filter(v => v.at <= at && v.at > at - 70).map(v => v.db)) }));
    const peakDb = Math.max(...values.map(v => v.db));
    const quietDb = Math.min(...values.map(v => v.db));
    const middle = (peakDb + quietDb) / 2;
    const starts = values.filter((v, i) => i > 0 && v.db >= middle && values[i - 1].db < middle).map(v => v.at);
    const gaps = starts.slice(1).map((at, i) => (at - starts[i]) / 1000).sort((a, b) => a - b);
    return { peakDb, quietDb, period: gaps.length ? gaps[Math.floor(gaps.length / 2)] : null };
  }, { what, ms, LOOPS });
}

export const deck = async (page: Page, action: 'play' | 'stop') => {
  const reply = await page.evaluate(action => (window as unknown as Api).electronAPI.deck[action]('loop-a'), action);
  expect(reply, action).toMatchObject({ success: true });
};
export const sampleTracks = (page: Page) => page.evaluate(async plugin => {
  const api = (window as unknown as Api).electronAPI;
  const scene = (await api.projectBinding.getCurrentProject()).project.active_scene_id;
  const list = await api.pluginHost.invoke(plugin, 'getPluginSampleTracks', [], scene) as { track: { id: string }; sample: { filename: string } }[];
  return list.map(({ track, sample }) => ({ id: track.id, filename: sample.filename }));
}, LOOPS);

/**
 * A loop from the musician's disk: picked with the panel's button, fitted to the scene, heard at the project's tempo,
 * kept across a reload, deleted and brought back by Undo, and heard on its own from the library.
 * Start from a new project whose scene is described and has no tracks.
 */
export async function exerciseSampleTrack(page: Page, host: SampleHost) {
  const { tempo } = await project(page);
  const bar = 240 / tempo;
  const row = (id: string) => page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
  const fromDisk = page.getByTestId('import-sample-button');
  const shownWithoutReload = await loadedOnce(page);

  // The loop's own tempo is a fifth slower than the project's, so its bars are too long until it is fitted.
  const loop: PickedFile = { name: `pulse_${tempo - 20}bpm.wav`, bytes: pulseLoop(tempo - 20, 4, 440) };
  await host.answerDialog([loop], () => fromDisk.click());
  await expect.poll(async () => (await sampleTracks(page)).length, { message: 'the loop is on a track', timeout: 30000 }).toBe(1);
  const [{ id }] = await sampleTracks(page);
  await expect(row(id), 'its row is shown').toBeVisible({ timeout: 10000 });

  await deck(page, 'play');
  const heard = await listen(page, { track: id }, bar * 4500);
  expect(heard.peakDb, 'the loop sounds').toBeGreaterThan(-30);
  expect(heard.quietDb, 'and rests in the second half of its bar').toBeLessThan(heard.peakDb - 12);
  expect(heard.period, 'each bar starts on the project\'s bar').not.toBeNull();
  expect(Math.abs(heard.period! - bar), `a bar lasts ${bar} s, heard ${heard.period} s`).toBeLessThan(0.08);

  await row(id).getByTestId('sdk-mute-button').click();
  await expect.poll(async () => (await listen(page, 'master', 400)).peakDb, { message: 'a muted loop is silent', timeout: 15000 }).toBeLessThan(-60);
  await row(id).getByTestId('sdk-mute-button').click();
  await expect.poll(async () => (await listen(page, 'master', bar * 1000)).peakDb, { message: 'and heard again', timeout: 15000 }).toBeGreaterThan(-40);
  await deck(page, 'stop');
  await shownWithoutReload();

  await page.reload();
  await apiReady(page);
  await expect(row(id), 'the track is saved').toBeAttached({ timeout: 15000 });
  await openPanel(page, 'samples');
  await deck(page, 'play');
  expect((await listen(page, { track: id }, bar * 1500)).peakDb, 'and sounds after a reload').toBeGreaterThan(-30);

  await row(id).getByTestId('sdk-delete-button').click();
  await page.getByTestId('track-delete-confirm-confirm').click();
  await expect(row(id), 'a deleted loop leaves the list').toHaveCount(0);
  await expect.poll(async () => (await listen(page, 'master', 400)).peakDb, { message: 'and is silent', timeout: 15000 }).toBeLessThan(-60);
  await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo());
  await expect(row(id), 'one Undo brings it back').toBeVisible({ timeout: 10000 });
  expect((await listen(page, { track: id }, bar * 1500)).peakDb, 'with its sound').toBeGreaterThan(-30);
  await deck(page, 'stop');
  await expect.poll(async () => (await listen(page, 'master', 300)).peakDb, { timeout: 15000 }).toBeLessThan(-60);

  // The same file again is the same sample. A file that is no audio is refused by name and adds nothing.
  await host.answerDialog([loop, { name: 'notes.wav', bytes: Buffer.from('not audio') }], () => fromDisk.click());
  await expect(page.getByText(/notes\.wav/).first(), 'the refused file is named').toBeVisible({ timeout: 30000 });
  await expect.poll(async () => (await sampleTracks(page)).length).toBe(2);
  if (!host.listsImports) return;
  const library = await page.evaluate(plugin => (window as unknown as Api).electronAPI.pluginHost.invoke(plugin, 'getSamples', []), LOOPS) as { filename: string }[];
  expect(library.filter(s => s.filename === loop.name), 'one line in the library').toHaveLength(1);

  // The library's speaker button plays the file by itself.
  await page.getByTestId('add-sample-button').click();
  const preview = page.getByTestId('sample-picker').getByRole('button', { name: 'Preview sample' }).first();
  await preview.click();
  await expect.poll(async () => (await listen(page, 'master', 300)).peakDb, { message: 'the preview sounds', timeout: 10000 }).toBeGreaterThan(-40);
  await page.getByTestId('sample-picker').getByRole('button', { name: 'Stop preview' }).first().click();
  // The meter falls about 15 dB a second, so the file's rests never read this low, and five seconds end before it does.
  await expect.poll(async () => (await listen(page, 'master', 100)).peakDb, { message: 'and stops', timeout: 5000 }).toBeLessThan(-60);
}
