/** The shortcuts do their work on the real page, also right after a hand was on a slider or in a text field. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { openPanel, rows } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

type Keyed = { __taken?: boolean };

test('undo, save, settings and help work with a slider or a text field in focus @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Keys');
  const made = await plugin<{ id: string }>('createTrack', [{ name: 'One', role: 'lead' }]);
  await openPanel(page, 'synths');
  const count = async () => (await rows(page)).filter((row) => row.id === made.id).length;
  await expect.poll(count).toBe(1);
  await page.evaluate(() => window.addEventListener('keydown', (e) => {
    (window as unknown as Keyed).__taken = undefined;
    setTimeout(() => { (window as unknown as Keyed).__taken = e.defaultPrevented; }, 0);
  }, true));
  const taken = () => page.evaluate(() => (window as unknown as Keyed).__taken);
  const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${made.id}"]`);
  const slider = row.locator('input[type="range"]').first();

  await slider.focus();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText('Project Saved').first()).toBeVisible();
  await expect.poll(taken, 'the browser does not open its own window').toBe(true);

  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(count, 'undo removes the row').toBe(0);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect.poll(count, 'redo brings it back').toBe(1);

  // In a text field: Undo edits the text, Save still saves the song.
  const prompt = row.getByTestId('sdk-prompt-input');
  await prompt.click();
  await prompt.pressSequentially('warm');
  await page.keyboard.press('ControlOrMeta+z');
  expect(await count()).toBe(1);
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(taken, 'also from a text field').toBe(true);

  await page.keyboard.press('ControlOrMeta+/');
  const help = page.getByTestId('keyboard-shortcuts');
  await expect(help).toContainText('Save project');
  await expect(help, 'nothing to reconnect on the Web').not.toContainText('audio engine');
  await expect(help, 'the timeline is on Desktop only').not.toContainText('In the Arranger');
  await expect(help).toContainText('In the piano roll');
  await page.keyboard.press('Escape');
  await expect(help).toHaveCount(0);
  // Where / is typed with Shift (Shift+7 on a German keyboard), the page gets both.
  await page.evaluate(() => {
    const mac = navigator.platform.toUpperCase().includes('MAC');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', shiftKey: true, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true }));
  });
  await expect(help).toBeVisible();
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Tab');
    await expect(help.locator(':focus'), 'Tab stays in the window').toHaveCount(1);
  }
  await page.keyboard.press('Escape');
  await expect(help).toHaveCount(0);

  const scenes = page.getByTestId('accordion-section-scenes');
  await openPanel(page, 'scenes');
  await expect(scenes.locator('[data-scene-id][aria-current="true"]'), 'the active scene is said').toHaveCount(1);
  await expect(scenes.getByRole('slider', { name: /^Volume of / })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Show arranger: Transitions & Minstrel' })).toHaveCount(1);

  await page.keyboard.press('ControlOrMeta+,');
  await expect(page.getByTestId('settings-done')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('settings-done')).toHaveCount(0);
});
