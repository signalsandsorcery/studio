import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { projectCommand } from '../flows/project-menu';
import { deck, exerciseSampleTrack, listen, pulseLoop, sampleTracks, type PickedFile, type SampleHost } from '../flows/sample-track';
import { apiReady, openPanel, project, type Studio } from '../flows/studio-page';
import { answerFileChooser } from './helpers/file-chooser';
import { openNewProject } from './helpers/page-host';
import { launchStudio } from './helpers/studio-harness';
import { onlyOnDesktop } from './helpers/web-surface';

onlyOnDesktop('The Loops panel', 'library-tools.spec.ts and by-hand.spec.ts');

const webDialog = (page: Page): SampleHost => ({ listsImports: true, answerDialog: answerFileChooser(page) });

/** The first loop's track as the project has it, without the times: opening a file sets them anew. */
const loopTrack = async (page: Page) => {
  const [{ id }] = await sampleTracks(page);
  const { createdAt: _created, updatedAt: _updated, ...track } = await page.evaluate(id => (window as unknown as Studio).electronAPI
    .pluginHost.invoke('@signalsandsorcery/loops', 'getTrackInfo', [id]), id) as { id: string; meta?: Record<string, unknown>; createdAt: string; updatedAt: string };
  return track;
};

test('sample-track: a loop from disk is fitted, heard, saved, undone and previewed @web', async ({ page }) => {
  test.setTimeout(120_000);
  await openNewProject(page, 'Sample track');
  await exerciseSampleTrack(page, webDialog(page));
});

/** The same 16-bit stereo sound at 44,100 Hz as an AIFF. */
function asAiff(wav: Buffer): Buffer {
  const sound = Buffer.from(wav.subarray(44)).swap16();
  const head = Buffer.alloc(54);
  head.write('FORM', 0, 'latin1'); head.writeUInt32BE(46 + sound.length, 4); head.write('AIFFCOMM', 8, 'latin1'); head.writeUInt32BE(18, 16);
  head.writeUInt16BE(2, 20); head.writeUInt32BE(sound.length / 4, 22); head.writeUInt16BE(16, 26); Buffer.from([0x40, 0x0e, 0xac, 0x44]).copy(head, 28);
  head.write('SSND', 38, 'latin1'); head.writeUInt32BE(8 + sound.length, 42);
  return Buffer.concat([head, sound]);
}

test('sample-track: an AIFF from the import button lasts as long as its WAV, to the frame, and is heard @web', async ({ page }) => {
  test.setTimeout(120_000);
  await openNewProject(page, 'AIFF loop');
  const { tempo } = await project(page);
  const wav = pulseLoop(tempo, 1, 440);
  const loop: PickedFile = { name: `pulse_${tempo}bpm.aif`, bytes: asAiff(wav) };
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('import-sample-button').click();
  const input = (await chooser).element();
  expect((await input.getAttribute('accept'))!.split(','), 'the dialog offers this ending').toContain('.aif');
  await (await chooser).setFiles([{ name: loop.name, mimeType: 'audio/aiff', buffer: loop.bytes }]);
  await expect.poll(async () => (await sampleTracks(page)).length, { timeout: 30_000 }).toBe(1);
  const [sample] = await page.evaluate(() => (window as unknown as Studio).electronAPI.pluginHost
    .invoke('@signalsandsorcery/loops', 'getSamples', [])) as { durationSeconds: number }[];
  expect(sample!.durationSeconds * 44_100).toBeCloseTo((wav.length - 44) / 4, 3);
  await deck(page, 'play');
  expect((await listen(page, 'master', 3000)).peakDb).toBeGreaterThan(-30);
  await deck(page, 'stop');
});

test('sample-track: a song file names its loops; elsewhere a missing one is named, and heard once its file is imported @web', async ({ page, browser }) => {
  test.setTimeout(120_000);
  await openNewProject(page, 'Song with a loop');
  const { tempo } = await project(page);
  const loop: PickedFile = { name: `pulse_${tempo - 20}bpm.wav`, bytes: pulseLoop(tempo - 20, 1, 440) };
  await webDialog(page).answerDialog([loop], () => page.getByTestId('import-sample-button').click());
  await expect.poll(async () => (await sampleTracks(page)).length, { timeout: 30_000 }).toBe(1);

  page.once('dialog', dialog => void dialog.accept('Song elsewhere'));
  const [download] = await Promise.all([page.waitForEvent('download'), projectCommand(page, 'Save As...')]);
  await expect(page.getByText(new RegExp(`import the files again to hear: .*pulse_${tempo - 20}bpm`)).first()).toBeVisible();
  const saved = await loopTrack(page);
  expect(saved.meta).toMatchObject({ sample: { fit: { bpm: tempo } }, audio: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } });

  const fresh = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const other = await fresh.newPage();
    await launchStudio(other, { e2eTestMode: true });
    const open = other.waitForEvent('filechooser').then(async chooser => chooser.setFiles({
      name: 'song.sasplay', mimeType: 'application/zip', buffer: await readFile(await download.path()),
    }));
    await Promise.all([open, projectCommand(other, 'Open...')]);
    await expect.poll(async () => (await sampleTracks(other)).length, { timeout: 15_000 }).toBe(1);
    expect(await loopTrack(other), 'every field of the track is in the file').toEqual(saved);

    await deck(other, 'play');
    await expect(other.getByText(/import the file again/).first(), 'the silent loop is named').toBeVisible({ timeout: 15_000 });
    expect((await listen(other, 'master', 600)).peakDb).toBeLessThan(-60);
    await deck(other, 'stop');

    // The file again, from the picker's own import: its track sounds as it did.
    const library = await other.evaluate(() => (window as unknown as Studio).electronAPI.pluginHost.invoke('@signalsandsorcery/loops', 'getSamples', []));
    expect(library).toEqual([]);
    await openPanel(other, 'samples');
    await webDialog(other).answerDialog([loop], () => other.getByTestId('import-sample-button').click());
    await expect.poll(async () => (await sampleTracks(other)).length, { timeout: 30_000 }).toBe(2);
    await deck(other, 'play');
    await expect.poll(async () => (await listen(other, { track: saved.id }, 1500)).peakDb, { timeout: 20_000 }).toBeGreaterThan(-30);
    await deck(other, 'stop');
  } finally { await fresh.close(); }
});

test('sample-track: without the loop engine the page says why no loop was added @web', async ({ page }) => {
  // A server that has no such file answers with the app's page.
  await page.route('**/loop-web/loop_web.wasm*', route => route.fulfill({ contentType: 'text/html', body: '<title>Studio</title>' }));
  await openNewProject(page, 'No loop engine');
  await webDialog(page).answerDialog([{ name: 'pulse_90bpm.wav', bytes: pulseLoop(90, 1, 440) }], () => page.getByTestId('import-sample-button').click());
  await expect(page.getByText(/part of Studio that reads and fits loops could not be loaded/).first()).toBeVisible({ timeout: 30_000 });
  expect(await sampleTracks(page)).toHaveLength(0);
});

test('sample-track: audio that no project names is removed after a day, the rest still plays @web', async ({ page }) => {
  const files = () => page.evaluate(async () => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('sas-samples-v1');
    const names: string[] = [];
    for await (const name of (folder as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
    return names.sort();
  });
  await openNewProject(page, 'Two loops');
  // A private window may refuse this storage. The app keeps files in the browser's database there, which goes with the window.
  const refused = await page.evaluate(() => navigator.storage.getDirectory().then(() => false, () => true));
  test.skip(refused, 'nothing to clean up: this private window keeps no files');
  const { tempo } = await project(page);
  const loops = [440, 660].map(hz => ({ name: `pulse${hz}_${tempo - 20}bpm.wav`, bytes: pulseLoop(tempo - 20, 1, hz) }));
  await webDialog(page).answerDialog(loops, () => page.getByTestId('import-sample-button').click());
  await expect.poll(async () => (await sampleTracks(page)).length, { timeout: 30_000 }).toBe(2);
  const [kept, gone] = await sampleTracks(page);
  const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${gone.id}"]`);
  await row.getByTestId('sdk-delete-button').click();
  await page.getByTestId('track-delete-confirm-confirm').click();
  await expect(row).toHaveCount(0);
  const before = await files();
  expect(before, 'two files as picked and two fitted').toHaveLength(4);

  await page.reload();
  await apiReady(page);
  expect(await files(), 'nothing goes on the first day').toEqual(before);

  await page.clock.setSystemTime(Date.now() + 2 * 24 * 60 * 60 * 1000);
  await page.reload();
  await apiReady(page);
  await expect.poll(files, { message: 'the deleted track\'s fitted audio goes' }).toHaveLength(3);
  await deck(page, 'play');
  await expect.poll(async () => (await listen(page, { track: kept.id }, 1500)).peakDb, { timeout: 20_000 }).toBeGreaterThan(-30);
  await deck(page, 'stop');
});
