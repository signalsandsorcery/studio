import { expect, test } from './fixtures/electron-fixture';
import CliHttpHelper from './fixtures/http-helper';
import { isolated } from './isolated-profile';
import { allow, compose } from './tones';
import { openPanel, tracks } from '../flows/studio-page';

/**
 * A computer without any plug-in, with the mouse. The other zero-VST3 test calls the panels' API, and so passes by the rule
 * of the buttons and by the synth that a panel names itself.
 * On Windows the app is shown an empty program folder, so that a Surge XT on this computer does not count.
 */
test.skip(!isolated, 'Dedicated isolated native runner required');
test.setTimeout(240_000);

const PANELS = [
  ['synths', 'synth', 'Add Track'], ['bass', 'bass', 'Add Bassline'], ['ensemble', 'ensemble', 'Add Ensemble'],
  ['arp', 'arp', 'Add Arp'], ['pads', 'pad', 'Add Pads'],
] as const;

test('every synth panel adds a track with the built-in synth, and nothing waits for Surge XT', async ({ page, electronApp }, info) => {
  await allow(electronApp);
  if (process.platform === 'win32') {
    await electronApp.evaluate((_, empty) => { process.env.ProgramFiles = empty; }, info.outputPath('no-programs'));
    await page.evaluate(() => (window as unknown as { electronAPI: { surge: { checkStatus(): void } } }).electronAPI.surge.checkStatus());
  }
  await compose(page, (name) => info.outputPath(name), []);
  const pill = page.getByRole('button', { name: /All Systems Connected|Setup Needed|Connection Error|Connecting/ }).first();
  for (const [section, plugin, label] of PANELS) {
    await openPanel(page, section);
    const panel = page.getByTestId(`accordion-section-${section}`);
    const add = panel.getByRole('button', { name: label, exact: true });
    const owner = `@signalsandsorcery/${plugin}-generator`;
    await expect.soft(add, `${section}: ${label}`).toBeEnabled({ timeout: 15_000 });
    await add.click({ timeout: 5_000 }).catch(() => undefined);
    await expect.configure({ soft: true }).poll(async () => (await tracks(page, owner)).length, { message: `${section}: tracks after ${label}`, timeout: 15_000 }).toBe(1);
    console.log(`[zero] ${section}:`, JSON.stringify(await tracks(page, owner)), JSON.stringify((await page.locator('[role="alert"], [role="status"]').allInnerTexts()).filter(Boolean)));
  }
  const surge = await page.evaluate(() => (window as unknown as { electronAPI: { setup: { checkSurgeXt(): Promise<{ installed: boolean }> } } }).electronAPI.setup.checkSurgeXt());
  console.log('[zero] Surge:', JSON.stringify(surge));
  console.log('[zero] pill:', await pill.innerText(), '|', await pill.getAttribute('title'));
  await page.screenshot({ path: info.outputPath('after.png') });
  await expect.soft(page.getByText(/Surge XT.*(not in its list|could not|wasn't found)|synth could not be loaded/i)).toHaveCount(0);
  expect.soft(await pill.getAttribute('title') ?? '', 'the synth is ready').not.toMatch(/synth/i);

  // An agent gives an empty track its synth.
  const agent = new CliHttpHelper();
  const made = await agent.execute('dsl_track_create', { name: 'Empty', role: 'lead' });
  expect.soft(await agent.execute('rack_set_instrument', { trackGuid: made.guid ?? made.changes?.trackId }), 'the synth of an empty track').toMatchObject({ success: true, changes: { pluginIndex: 0 } });

  await pill.click();
  if (!surge.installed) await expect(page.getByText('Only songs made with Surge XT need it.')).toBeVisible();
  await expect(page.getByText(`SSE on port ${process.env.SAS_NATIVE_MCP_PORT ?? 19100}`)).toBeVisible();
  await page.screenshot({ path: info.outputPath('details.png') });
});
