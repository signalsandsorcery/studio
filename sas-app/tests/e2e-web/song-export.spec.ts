/** The Arranger's song with notes in one scene and a loop from disk in the next: drawn, played, and exported as a WAV that is read back. */
import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { decodeSamples, parseWavHeader } from '../../src/shared/audio/loop-wav';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { listen, pulseLoop, sampleTracks } from '../flows/sample-track';
import { project } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

const RATE = 48_000;
const BASS = '@signalsandsorcery/bass-generator';
type Lab = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string } }>;
    createScene(name: string): Promise<{ success: boolean; sceneId: string }>;
  };
  tools: { execute(name: string, params: object): Promise<{ changes?: { status?: string } }> };
  arrangement: {
    enterMode(id: string): Promise<{ ok: boolean }>;
    export(params: object): Promise<{ success: boolean; changes?: { jobId: string } }>;
    exportCancel(jobId?: string): Promise<{ success: boolean }>;
    getPeaks(): Promise<{ ok: boolean; data: { tracks: Record<string, { levels: { max: Float32Array }[] }> } }>;
  };
} };
const invoke = (page: Page, plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> =>
  page.evaluate(([p, m, a, s]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, m, a, s), [plugin, method, args, scene] as const);

async function exportSong(page: Page, tail?: number) {
  await page.getByRole('button', { name: 'Export…' }).click();
  await expect(page.getByTestId('export-download')).toBeVisible();
  await page.getByTestId('export-master').uncheck();
  await expect(page.getByTestId('export-name')).toHaveValue('Two scenes Bounce');
  await page.getByTestId('export-tail-mode').selectOption(tail === undefined ? 'auto' : 'fixed');
  if (tail !== undefined) await page.getByTestId('export-tail-seconds').fill(String(tail));
  const saved = page.waitForEvent('download');
  await page.getByTestId('export-start').click();
  const download = await saved;
  await expect(page.getByTestId('export-done')).toBeVisible();
  await page.getByTestId('export-done').getByRole('button', { name: 'Close' }).click();
  const wav = new Uint8Array(await readFile(await download.path()));
  const fmt = parseWavHeader(wav);
  const samples = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  /** The level between two times, in dB. */
  const db = (from: number, to: number): number => {
    const part = samples.subarray(Math.round(from * RATE) * 2, Math.round(to * RATE) * 2);
    return 10 * Math.log10(part.reduce((sum, x) => sum + x * x, 0) / part.length + 1e-20);
  };
  /** The first frame at or after `from` that is louder than -34 dB. */
  const onset = (from: number): number => samples.findIndex((x, i) => i >= Math.round(from * RATE) * 2 && Math.abs(x) > 0.02) / 2;
  return { name: download.suggestedFilename(), fmt, frames: samples.length / 2, db, onset };
}

test('song-export: notes and a loop from disk are drawn, played and written to one file @web', async ({ page }) => {
  test.setTimeout(240_000);
  await openNewProject(page, 'Two scenes');
  const { tempo } = await project(page);
  const bar = 240 / tempo;
  const first = (await page.evaluate(() => (window as unknown as Lab).electronAPI.projectBinding.getCurrentProject())).project.activeSceneId;
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('import-sample-button').click();
  await (await chooser).setFiles([{ name: `pulse_${tempo}bpm.wav`, mimeType: 'audio/wav', buffer: pulseLoop(tempo, 4, 440) }]);
  await expect.poll(async () => (await sampleTracks(page)).length, { timeout: 30_000 }).toBe(1);
  const loop = (await sampleTracks(page))[0].id;
  const { sceneId: second } = await page.evaluate(() => (window as unknown as Lab).electronAPI.projectBinding.createScene('Second'));
  const { id: bass } = await invoke(page, BASS, 'createTrack', [{ name: 'Low' }], second) as { id: string };
  await invoke(page, BASS, 'writeMidiClip', [bass, { notes: [{ pitch: 40, velocity: 110, startBeat: 0, durationBeats: 16 }] }], second);

  await page.getByRole('button', { name: 'Show arranger' }).click();
  await page.getByTestId('arrangement-start').click();
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
  const drawn = await page.evaluate(async () => {
    const { data } = await (window as unknown as Lab).electronAPI.arrangement.getPeaks();
    return Object.fromEntries(Object.entries(data.tracks).map(([id, { levels }]) => [id, Math.max(...levels[0].max)]));
  });
  expect(Object.keys(drawn).sort()).toEqual([bass, loop].sort());
  expect(drawn[loop], 'the loop as it is in its file').toBeCloseTo(0.5, 1);

  // Heard: one loop used to stop the whole song from playing.
  await page.getByTestId('arrangement-play').click();
  await expect(page.getByTestId('arrangement-play')).toHaveText('Stop');
  expect((await listen(page, 'master', 1500)).peakDb).toBeGreaterThan(-30);
  await page.getByTestId('arrangement-play').click();

  const plain = await exportSong(page, 0);
  expect(plain.name).toBe('Two scenes Bounce.wav');
  expect(plain.fmt).toMatchObject({ audioFormat: 3, channels: 2, sampleRate: RATE, bitsPerSample: 32 });
  expect(plain.frames).toBe(Math.round(8 * bar * RATE));
  // The loop sounds for the first half of each bar.
  expect(plain.db(0.1 * bar, 0.4 * bar)).toBeGreaterThan(-30);
  expect(plain.db(0.6 * bar, 0.9 * bar)).toBeLessThan(-90);
  expect(plain.db(4.5 * bar, 5.5 * bar)).toBeGreaterThan(-40);
  const starts = [plain.onset(0), plain.onset(4 * bar)];

  // A compressor holds one scene back. Both sections still begin where they did.
  await invoke(page, BASS, 'loadPanelBusFx', [second, 'web-compressor'], second);
  const held = await exportSong(page, 0);
  expect(Math.abs(held.onset(0) - starts[0]), 'the start, in frames').toBeLessThanOrEqual(1);
  expect(Math.abs(held.onset(4 * bar) - starts[1]), 'the second section, in frames').toBeLessThan(48);

  // A track's curve is in the file from its first sample.
  await invoke(page, BASS, 'setTrackVolumeAutomation', [bass, [{ time: 0, db: -24 }, { time: 3 * bar, db: 0 }]], second);
  const faded = await exportSong(page, 0);
  expect(held.db(4 * bar + 0.05, 4 * bar + 0.3) - faded.db(4 * bar + 0.05, 4 * bar + 0.3), 'the curve').toBeGreaterThan(10);

  // What an effect still holds at the end is in the file, and no silence after it.
  await invoke(page, BASS, 'loadPanelBusFx', [second, 'web-reverb'], second);
  const ringing = await exportSong(page);
  const end = ringing.frames / RATE;
  expect(end - 8 * bar, 'the tail, in seconds').toBeGreaterThan(0.05);
  expect(end - 8 * bar).toBeLessThan(10);
  expect(ringing.db(end - 0.05, end)).toBeGreaterThan(-110);

  // The Arranger's own mute leaves the row out, and the dialog says which.
  await page.getByTestId('arrangement-pane').getByRole('button', { name: /^Mute/ }).first().click();
  await page.getByRole('button', { name: 'Export…' }).click();
  await expect(page.getByTestId('export-silenced')).toContainText('pulse');
  await page.getByTestId('arrangement-export').getByRole('button', { name: 'Close' }).click();
  const muted = await exportSong(page, 0);
  expect(muted.db(0.1 * bar, 0.4 * bar)).toBeLessThan(-90);
  expect(muted.db(4.5 * bar, 5.5 * bar)).toBeGreaterThan(-60);
});

test('song-export: a cancelled export gives no file, and the next one does @web', async ({ page }) => {
  await openNewProject(page, 'Cancelled');
  const { id: bass } = await invoke(page, BASS, 'createTrack', [{ name: 'Low' }]) as { id: string };
  await invoke(page, BASS, 'writeMidiClip', [bass, { notes: [{ pitch: 40, velocity: 110, startBeat: 0, durationBeats: 4 }] }]);
  const files: string[] = [];
  page.on('download', (file) => files.push(file.suggestedFilename()));
  const status = await page.evaluate(async () => {
    const { arrangement, projectBinding, tools } = (window as unknown as Lab).electronAPI;
    await arrangement.enterMode((await projectBinding.getCurrentProject()).project.id);
    const { changes } = await arrangement.export({ name: 'Never', outputs: ['mix'] });
    if (!(await arrangement.exportCancel(changes?.jobId)).success) throw Error('not cancelled');
    return (await tools.execute('get_job_status', { jobId: changes?.jobId })).changes?.status;
  });
  expect(status).toBe('cancelled');
  await page.waitForTimeout(3000);
  expect(files).toEqual([]);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.export({ name: 'Wanted', outputs: ['mix'] }));
  await expect.poll(() => files).toEqual(['Wanted.wav']);
});
