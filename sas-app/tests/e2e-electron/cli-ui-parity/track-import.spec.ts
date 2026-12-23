/** Importing a part of another scene and exporting MIDI. The steps are the shared flow; this file is Desktop's adapter. */
import { readFile } from 'node:fs/promises';
import { test, expect } from './_harness';
import { exerciseTrackImport } from '../../flows/track-import';

test('track-import: a part of another scene is imported, repeated, saved and exported as MIDI', async ({ page, electronApp }, info) => {
  test.setTimeout(120_000);
  await exerciseTrackImport(page, {
    savedZip: async (press) => {
      const filePath = info.outputPath('tracks.zip');
      await electronApp.evaluate(({ dialog }, filePath) => {
        const original = dialog.showSaveDialog;
        dialog.showSaveDialog = async () => {
          dialog.showSaveDialog = original;
          return { canceled: false, filePath };
        };
      }, filePath);
      await press();
      await expect.poll(() => readFile(filePath).then(b => b.length, () => 0)).toBeGreaterThan(100);
      return readFile(filePath);
    },
  });
});
