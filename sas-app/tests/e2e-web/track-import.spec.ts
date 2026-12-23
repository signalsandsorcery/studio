import { readFile } from 'node:fs/promises';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { deck, listen } from '../flows/sample-track';
import { exerciseTrackImport } from '../flows/track-import';
import { openNewProject } from './helpers/page-host';

test('track-import: a part of another scene is imported, repeated, heard, saved and exported as MIDI @web', async ({ page }) => {
  test.setTimeout(120_000);
  await openNewProject(page, 'Import');
  await exerciseTrackImport(page, {
    savedZip: async (press) => {
      const download = page.waitForEvent('download');
      await press();
      return readFile(await (await download).path());
    },
    heard: async () => {
      await deck(page, 'play');
      await expect.poll(async () => (await listen(page, 'master', 1500)).peakDb, 'the copy sounds').toBeGreaterThan(-50);
      await deck(page, 'stop');
    },
  });
});
