/** What a note still sounds after its scene's end: in the scene's own view, in the Arranger's file, and at the end of the song. */
import type { Page } from '@playwright/test';
import { decodeSamples, parseWavHeader } from '../../src/shared/audio/loop-wav';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, type Speakers } from './helpers/speakers';

const SYNTH = '@signalsandsorcery/synth-generator';
const RATE = 48_000;
type Lab = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
  };
  arrangement: {
    play(from: number): Promise<{ ok: boolean }>;
    getPosition(): Promise<{ data: { playing: boolean } }>;
  };
} };

/** Two scenes of eight seconds: a pad whose last note ends with its scene, and one that has nothing for its first second. */
async function song(page: Page): Promise<void> {
  await openNewProject(page, 'Tails');
  await page.evaluate(async (synth) => {
    const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    const first = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const { sceneId: second } = await projectBinding.createScene('Second');
    for (const [scene, start] of [[first, 12], [second, 14]] as const) {
      const { id } = await pluginHost.invoke(synth, 'createTrack', [{ name: 'Pad' }], scene) as { id: string };
      await pluginHost.invoke(synth, 'setTrackPreset', [id, 'pad-shimmer-air'], scene);
      await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [{ pitch: 60, velocity: 110, startBeat: start, durationBeats: 16 - start }] }], scene);
    }
  }, SYNTH);
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await page.getByTestId('arrangement-start').click();
}

/** The file that Export makes, taken where the page hands it to the browser. */
async function exported(page: Page): Promise<Float64Array> {
  await page.evaluate(() => {
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob) => { Object.assign(window, { made: blob }); return make(blob); };
  });
  await page.getByRole('button', { name: 'Export…' }).click();
  await page.getByTestId('export-master').uncheck();
  await page.getByTestId('export-tail-mode').selectOption('auto');
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-done')).toBeVisible({ timeout: 60_000 });
  const text = await page.evaluate(() => new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL((window as unknown as { made: Blob }).made);
  }));
  const wav = new Uint8Array(Buffer.from(text, 'base64'));
  const fmt = parseWavHeader(wav);
  return decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
}

test('note-tails: a release rings on over the next section and after the song @web', async ({ page }) => {
  test.setTimeout(120_000);
  await song(page);
  const sound = await exported(page);
  const db = (second: number): number => {
    let peak = 0;
    for (let i = Math.round(second * RATE) * 2; i < Math.round((second + 0.1) * RATE) * 2; i += 1) peak = Math.max(peak, Math.abs(sound[i] ?? 0));
    return peak > 0 ? 20 * Math.log10(peak) : -200;
  };
  for (const end of [8, 16]) {
    const levels = [-0.1, 0, 0.1, 0.2, 0.3, 0.4, 0.5].map((after) => db(end + after));
    expect(levels[0]).toBeGreaterThan(-40);
    expect(levels[1] - levels[0], 'the first tenth of the release').toBeGreaterThan(-12);
    for (let i = 1; i < levels.length; i += 1) expect(levels[i], 'softer and softer').toBeLessThan(levels[i - 1] + 0.5);
    expect(db(end + 0.9), 'over when the release is').toBeLessThan(-60);
  }
});

test('note-tails: a song that plays to its end lets its last notes ring, and Stop ends them @web', async ({ page }) => {
  test.setTimeout(120_000);
  await listenAtSpeakers(page);
  await page.reload();
  await apiReady(page);
  await song(page);
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
  /** Plays the last note, and tells how loud it is 0.3 s after the song's end, or after Stop half a second before it. */
  const after = async (stop: boolean): Promise<{ note: number; tail: number }> => {
    expect(await page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.play(14))).toMatchObject({ ok: true });
    await expect(page.getByTestId('arrangement-play')).toHaveText('Stop', { timeout: 15_000 });
    return page.evaluate(async (early) => {
      const { arrangement } = (window as unknown as Lab).electronAPI;
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const loud = (): number => Math.max(...(window as unknown as Speakers).heard());
      let note = -120;
      for (const begun = performance.now(); performance.now() - begun < 6000; await wait(20)) {
        if (!(await arrangement.getPosition()).data.playing) break;
        note = Math.max(note, loud());
        if (early && note > -40) document.querySelector<HTMLElement>('[data-testid="arrangement-play"]')!.click();
      }
      await wait(300);
      return { note, tail: loud() };
    }, stop);
  };
  const ended = await after(false);
  expect(ended.note, 'the note is heard').toBeGreaterThan(-40);
  expect(ended.tail, `its release after the end: ${JSON.stringify(ended)}`).toBeGreaterThan(ended.note - 40);
  const stopped = await after(true);
  expect(stopped.note, 'the note is heard').toBeGreaterThan(-40);
  expect(stopped.tail, `nothing after Stop: ${JSON.stringify(stopped)}`).toBeLessThan(stopped.note - 40);
});

test('note-tails: a frozen track rings into its next round as it does live @web', async ({ page }) => {
  test.setTimeout(120_000);
  await listenAtSpeakers(page);
  await page.reload();
  await apiReady(page);
  await openNewProject(page, 'Frozen');
  /** How loud each twentieth of a second is after the scene's end, in three rounds, and at the very start. */
  const rounds = await page.evaluate(async (synth) => {
    const lab = window as unknown as Speakers & {
      electronAPI: { deck: { setGlobalBPM(bpm: number): Promise<unknown> }; pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> } };
      __SAS_BROWSER_AUDIO__: { play(): Promise<{ success: boolean }>; stop(): void };
    };
    const { deck, pluginHost } = lab.electronAPI;
    await deck.setGlobalBPM(240);
    const { id } = await pluginHost.invoke(synth, 'createTrack', [{ name: 'Pad' }]) as { id: string };
    // The last note ends with the scene, which is four seconds long.
    await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [{ pitch: 60, velocity: 110, startBeat: 12, durationBeats: 4 }] }]);
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const rate = new AudioContext().sampleRate;
    const hear = async (): Promise<{ note: number; after: number[][] }> => {
      if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw Error('Play was refused');
      await wait(200);
      const recorder = lab.record();
      await wait(13_500);
      recorder.close();
      lab.__SAS_BROWSER_AUDIO__.stop();
      await wait(1000);
      const samples = recorder.read();
      const begins = samples.findIndex((x) => Math.abs(x) > 1e-3);
      const db = (seconds: number): number => {
        let peak = 0;
        const from = begins + Math.round(seconds * rate);
        for (let i = from; i < from + rate / 20; i += 1) peak = Math.max(peak, Math.abs(samples[i] ?? 0));
        return 20 * Math.log10(Math.max(1e-6, peak));
      };
      return { note: db(0.8), after: [1, 5, 9].map((end) => [0.02, 0.1, 0.2, 0.3, 0.4, 2].map((later) => db(end + later))) };
    };
    const live = await hear();
    await pluginHost.invoke(synth, 'freezeTrack', [id]);
    const frozen = await hear();
    return { live, frozen, state: await pluginHost.invoke(synth, 'getTrackFreezeState', [id]) };
  }, SYNTH);
  const words = JSON.stringify(rounds);
  expect(rounds.state, words).toMatchObject({ frozen: true });
  expect(rounds.live.note, words).toBeGreaterThan(-40);
  expect(Math.abs(rounds.frozen.note - rounds.live.note), words).toBeLessThan(1);
  for (const [round, levels] of rounds.live.after.slice(0, 2).entries()) {
    expect(levels[1]!, `it rings when it plays live: ${words}`).toBeGreaterThan(-60);
    for (const [i, db] of levels.entries()) if (db > -70) expect(Math.abs(rounds.frozen.after[round]![i]! - db), words).toBeLessThan(2);
    expect(rounds.frozen.after[round]!.at(-1), 'and is over later').toBeLessThan(-80);
  }
});
