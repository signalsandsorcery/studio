/** What asks to be noticed pulses three times and then stands still: a page at rest draws nothing. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openPanel, SYNTH } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

type Lab = { electronAPI: {
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }> };
} };

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`at-rest: a track that waits to be generated pulses ${reducedMotion === 'reduce' ? 'not at all where motion is unwanted' : 'three times'}, and stays amber @web`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion });
    await openNewProject(page, 'At rest');
    await page.evaluate(async (synth) => {
      const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
      const scene = (await projectBinding.getCurrentProject()).project.activeSceneId;
      await pluginHost.invoke(synth, 'createTrack', [{ name: 'S', role: 'lead' }], scene);
    }, SYNTH);
    await openPanel(page, 'synths');
    const row = page.getByTestId('sdk-track-row').filter({ visible: true }).first();
    const pulses = (): Promise<string[]> => page.evaluate(() => document.getAnimations()
      .filter((one) => one instanceof CSSAnimation && one.playState === 'running').map((one) => (one as CSSAnimation).animationName));
    await row.getByTestId('sdk-prompt-input').fill('a slow bell');
    const amber = 'rgb(251, 191, 36)';
    await expect(row).toHaveCSS('border-top-color', amber);
    if (reducedMotion === 'reduce') expect(await pulses()).toEqual([]);
    else await expect.poll(pulses).not.toEqual([]);
    await expect.poll(pulses, { timeout: 9000, message: 'nothing on the page moves any more' }).toEqual([]);
    await expect(row, 'it still asks').toHaveCSS('border-top-color', amber);
    await expect(row).toHaveCSS('opacity', '1');
    await row.screenshot({ path: info.outputPath('row.png') });
  });
}
