/** The scene of ../../flows/scene-export.ts as Desktop exports it. Web's file gives the same numbers; this file is Desktop's adapter. */
import { readFile } from 'node:fs/promises';
import { test } from './_harness';
import { answerOpenDialog } from './open-dialog';
import { allow, tool } from '../tones';
import { exerciseSceneExport } from '../../flows/scene-export';

test('scene-export: nine mixes of one scene, in numbers', async ({ page, electronApp }, info) => {
  test.setTimeout(180_000);
  await allow(electronApp);
  let made = 0;
  await exerciseSceneExport(page, {
    answerDialog: answerOpenDialog(electronApp, info),
    exported: async () => {
      const output = info.outputPath(`mix-${++made}.wav`);
      await tool(page, 'export_audio', { output });
      return new Uint8Array(await readFile(output));
    },
  });
});
