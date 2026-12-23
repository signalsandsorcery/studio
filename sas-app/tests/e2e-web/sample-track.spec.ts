import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { projectCommand } from '../flows/project-menu';
import { deck, exerciseSampleTrack, listen, pulseLoop, sampleTracks, type PickedFile, type SampleHost } from '../flows/sample-track';
import { openPanel, project, type Studio } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { launchStudio } from './helpers/studio-harness';

const webDialog = (page: Page): SampleHost => ({
  listsImports: true,
  answerDialog: async (files, press) => {
    const chooser = page.waitForEvent('filechooser');
    await press();
    await (await chooser).setFiles(files.map(f => ({ name: f.name, mimeType: 'audio/wav', buffer: f.bytes })));
  },
});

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
