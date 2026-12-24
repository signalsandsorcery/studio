/** What a note still sounds after its scene's end: in the scene's own view, in the Arranger's file, and at the end of the song. */
import type { Page } from '@playwright/test';
import { decodeSamples, parseWavHeader } from '../../src/shared/audio/loop-wav';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';

const SYNTH = '@signalsandsorcery/synth-generator';
const RATE = 48_000;
type Lab = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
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
