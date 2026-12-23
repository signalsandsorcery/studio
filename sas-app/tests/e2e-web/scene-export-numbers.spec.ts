/** The scene of ../flows/scene-export.ts as Web exports it. Desktop's file must give the same numbers. */
import type { Page } from '@playwright/test';
import { test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseSceneExport } from '../flows/scene-export';
import { answerFileChooser } from './helpers/file-chooser';
import { openNewProject } from './helpers/page-host';

type Made = { electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<{ success: boolean }> } } };

/** The bytes that the page hands to the browser's download. */
const exported = (page: Page) => async (): Promise<Uint8Array> => {
  const text = await page.evaluate(async () => {
    const real = URL.createObjectURL;
    let file: Blob | undefined;
    URL.createObjectURL = (blob: Blob) => { file = blob; return real.call(URL, blob); };
    try {
      const answer = await (window as unknown as Made).electronAPI.pluginHost.invoke('@signalsandsorcery/chat-plugin', 'executeAppTool', ['export_audio', { output: 'numbers.wav' }]);
      if (!answer.success || !file) throw Error(`No file: ${JSON.stringify(answer)}`);
    } finally { URL.createObjectURL = real; }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let out = '';
    for (let i = 0; i < bytes.length; i += 32768) out += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(out);
  });
  return new Uint8Array(Buffer.from(text, 'base64'));
};

test('scene-export: nine mixes of one scene, in numbers @web', async ({ page }) => {
  test.setTimeout(180_000);
  await openNewProject(page, 'Numbers');
  await exerciseSceneExport(page, { answerDialog: answerFileChooser(page), exported: exported(page) });
});
