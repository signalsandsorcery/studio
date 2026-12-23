/** The scene of ../../flows/scene-export.ts as Desktop exports it. Web's file gives the same numbers; this file is Desktop's adapter. */
import { readFile } from 'node:fs/promises';
import { test, expect } from './_harness';
import { answerOpenDialog } from './open-dialog';
import { allow, settled, tool } from '../tones';
import { exerciseSceneExport } from '../../flows/scene-export';
import { apiReady, project } from '../../flows/studio-page';

test('scene-export: nine mixes of one scene, in numbers', async ({ page, electronApp }, info) => {
  test.setTimeout(180_000);
  // The panels open only in a scene that is chosen and described.
  const scene = (await project(page)).active_scene_id;
  await tool(page, 'scene_activate', { sceneId: scene });
  expect(await page.evaluate(id => (window as unknown as { electronAPI: { projectBinding: {
    saveSceneContractPrompt(sceneId: string, prompt: string): Promise<{ success: boolean }> } } }).electronAPI.projectBinding
    .saveSceneContractPrompt(id, 'warm lofi'), scene)).toMatchObject({ success: true });
  await page.reload();
  await apiReady(page);
  // A panel's host stands a moment after the page: until then its calls are refused.
  for (const plugin of ['@signalsandsorcery/loops', '@signalsandsorcery/bass-generator']) {
    await expect.poll(() => page.evaluate(([p, s]) => (window as unknown as { electronAPI: { pluginHost: {
      invoke(plugin: string, method: string, args: unknown[], scene: string): Promise<unknown> } } }).electronAPI.pluginHost
      .invoke(p, 'getPluginTracks', [], s).then(Array.isArray, () => false), [plugin, scene] as const), { message: `the host of ${plugin}`, timeout: 30_000 }).toBe(true);
  }
  await allow(electronApp);
  let made = 0;
  await exerciseSceneExport(page, {
    answerDialog: answerOpenDialog(electronApp, info),
    exported: async () => {
      const output = info.outputPath(`mix-${++made}.wav`);
      await settled(page, 'export_audio', { output });
      return new Uint8Array(await readFile(output));
    },
  });
});
