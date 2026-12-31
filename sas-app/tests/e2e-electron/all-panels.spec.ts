import { expect, test } from './fixtures/electron-fixture';
import { apiReady, openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose } from './tones';

interface Panel { id: string; enabled: boolean }
type Studio = { electronAPI: { pluginManager: { list(): Promise<Panel[]>; setEnabled(id: string, on: boolean): Promise<unknown> } } };

/** The names of the panels' sections; Web has only `drums` and `synths` of these. */
const SECTIONS: Record<string, string> = {
  'drum-generator': 'drums', 'instrument-generator': 'instruments', 'synth-generator': 'synths', 'bass-generator': 'bass',
  'ensemble-generator': 'ensemble', 'arp-generator': 'arp', 'pad-generator': 'pads', animate: 'animate', 'mix-assets': 'mix-assets',
  loops: 'samples', prompt2audio: 'prompt2audio', stems: 'audio', recorder: 'recorder', 'chat-panel': 'chat',
  'text2voice-generator': 'text2voice', freesound: 'freesound',
};
/** Those a new profile shows without a visit to Settings. */
const FROM_THE_START = ['drums', 'instruments', 'synths', 'bass', 'ensemble', 'arp', 'pads', 'samples'];

test.describe('Every panel of the desktop, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('the first ones are there at once, all of them once switched on, and each opens with something in it', async ({ page }, info) => {
    test.setTimeout(150_000);
    const crashed: string[] = [];
    page.on('console', (message) => { if (message.text().includes('[PluginErrorBoundary]')) crashed.push(message.text().slice(0, 300)); });
    await compose(page, (name) => info.outputPath(name), []);
    const list = (): Promise<Panel[]> => page.evaluate(() => (window as unknown as Studio).electronAPI.pluginManager.list());
    const shown = (): Promise<string[]> => page.locator('[data-testid^="accordion-section-"]')
      .evaluateAll((all) => all.map((one) => one.getAttribute('data-testid')!.replace('accordion-section-', '')));
    await expect.poll(shown, 'before a visit to Settings').toEqual(expect.arrayContaining(FROM_THE_START));

    const panels = (await list()).filter(({ id }) => id.startsWith('@signalsandsorcery/'));
    expect(panels.map(({ id }) => id.split('/')[1]).sort()).toEqual(Object.keys(SECTIONS).sort());
    await page.evaluate(async (ids) => {
      for (const id of ids) await (window as unknown as Studio).electronAPI.pluginManager.setEnabled(id, true);
    }, panels.filter(({ enabled }) => !enabled).map(({ id }) => id));
    await page.reload();
    await apiReady(page);
    await expect.poll(async () => (await shown()).sort(), 'all switched on').toEqual(expect.arrayContaining(Object.values(SECTIONS).sort()));

    const seen: Record<string, { words: number; controls: number; height: number }> = {};
    for (const name of Object.values(SECTIONS)) {
      await openPanel(page, name);
      const section = page.getByTestId(`accordion-section-${name}`);
      await expect(section.getByText('Plugin Error')).toHaveCount(0);
      const body = section.locator('[data-testid^="accordion-content-"]');
      // The Stems panel without a stem has its Import and Add buttons beside its name and nothing below.
      await expect.poll(async () => (await body.innerText()).trim().length + await section.locator('button, input, select, textarea').count() - 1,
        `${name} has something in it`).toBeGreaterThan(0);
      seen[name] = await body.evaluate((node) => ({
        words: node.textContent!.trim().length, controls: node.querySelectorAll('button, input, select, textarea').length,
        height: Math.round(node.getBoundingClientRect().height),
      }));
      await page.screenshot({ path: info.outputPath(`${name}.png`) });
    }
    console.log(`[panels] ${JSON.stringify(seen)}`);
    for (const [name, { height }] of Object.entries(seen)) if (name !== 'audio') expect.soft(height, `${name} is open`).toBeGreaterThan(20);
    expect(crashed).toEqual([]);
  });
});
