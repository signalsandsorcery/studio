/**
 * The loops panel's "From disk" button. Only the native file dialog is substituted; the import, the fit and the sound
 * are the real ones. The steps and assertions are the shared flow; this file is Desktop's adapter.
 */
import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { test, expect } from './_harness';
import { exerciseSampleTrack } from '../../flows/sample-track';
import { apiReady, project } from '../../flows/studio-page';

test.describe('CLI ↔ UI parity · sample track', () => {
  test('a loop from disk is fitted, heard, saved, and undone', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    // A loop goes on a track only in a scene that is described.
    const scene = (await project(page)).active_scene_id;
    expect(await page.evaluate(scene => (window as unknown as { electronAPI: { projectBinding: {
      saveSceneContractPrompt(sceneId: string, prompt: string): Promise<{ success: boolean }> } } }).electronAPI.projectBinding
      .saveSceneContractPrompt(scene, 'warm lofi'), scene)).toMatchObject({ success: true });
    await page.reload();
    await apiReady(page);
    await exerciseSampleTrack(page, {
      listsImports: false,
      answerDialog: async (files, press) => {
        const filePaths = await Promise.all(files.map(async file => {
          const at = info.outputPath(path.basename(file.name));
          await writeFile(at, file.bytes);
          return at;
        }));
        await electronApp.evaluate(({ dialog }, filePaths) => {
          const original = dialog.showOpenDialog;
          dialog.showOpenDialog = async () => {
            dialog.showOpenDialog = original;
            return { canceled: false, filePaths };
          };
        }, filePaths);
        await press();
      },
    });
  });
});
