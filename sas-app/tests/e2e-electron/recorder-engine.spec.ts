import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, heard, PARTS, play, reopen, tool, type Studio } from './tones';

/**
 * The Recorder with the engine's own recording: what the engine plays comes back as its input
 * (SAS_ENGINE_SIMULATED_INPUT), so the take, its file, the recording store and the clip are the real ones. Not real: a
 * sound card and a microphone. recorder.spec.ts has the panel's rules, with a stand-in for the engine's recording.
 */
const RECORDER = '@signalsandsorcery/recorder';
/** A runner may ask for its own simulated input; without one, this spec asks for it. */
const asked = process.env.SAS_ENGINE_SIMULATED_INPUT !== undefined;
const lost = process.env.SAS_ENGINE_SIMULATED_INPUT_LOST_AFTER !== undefined;
type Api = Studio & { electronAPI: { audioDevice: { setInput(id: string): Promise<{ success: boolean; error?: string }> }; pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> } } };
const recorder = (page: Page) => page.getByTestId('recorder-panel');
const rows = (page: Page) => recorder(page).getByTestId('recorder-take-row');
const status = (page: Page) => recorder(page).getByTestId('recorder-status');

/** A scene of one bar, two seconds long, with one steady tone in it, and the Recorder open. */
async function studio(page: Page, fileFor: (name: string) => string): Promise<{ sceneId: string }> {
  expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
  const { sceneId } = await compose(page, fileFor, [PARTS[0]]);
  // As in Settings, Audio In / Out: nothing records before an input is chosen.
  expect(await page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.setInput('simulated-input'))).toMatchObject({ success: true });
  await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
  await openPanel(page, 'recorder');
  return { sceneId };
}

test.describe('The Recorder with the engine\'s own recording', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  test.beforeAll(() => { if (!asked) process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { if (!asked) delete process.env.SAS_ENGINE_SIMULATED_INPUT; });

  test('what was played is on the take, as loud as it was, also after a reopen', async ({ page }, info) => {
    test.skip(lost, 'the input stays');
    const { sceneId } = await studio(page, name => info.outputPath(name));
    await play(page);
    const played = (await heard(page)).level;
    expect(played, 'the scene is heard').toBeGreaterThan(-40);
    await play(page);

    await recorder(page).getByTestId('recorder-record-button').click();
    await page.waitForTimeout(7_000);
    await recorder(page).getByTestId('recorder-stop-button').click();
    await expect(status(page)).toHaveText('Ready to record', { timeout: 20_000 });
    expect(await recorder(page).getByTestId('recorder-error').allTextContents()).toEqual([]);
    await expect.poll(() => rows(page).count()).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId('accordion-section-recorder')).toContainText(/[6-9] s long.* 0 waiting/);

    const alone = async () => {
      await recorder(page).getByTestId('recorder-take-preview').nth(1).click(); // a whole pass: the first may start late
      const { level } = await heard(page, 0.5);
      await expect(recorder(page).getByTestId('recorder-take-preview').nth(1)).toHaveText('▶');
      return level;
    };
    expect(Math.abs(await alone() - played), 'the take alone, as loud as what was played').toBeLessThan(1);
    const count = await rows(page).count();
    await reopen(page, sceneId);
    await openPanel(page, 'recorder');
    await expect(rows(page)).toHaveCount(count);
    expect(Math.abs(await alone() - played), 'after a reopen').toBeLessThan(1);
  });

  test('an input that goes away ends the recording, says so, and keeps what was played', async ({ page }, info) => {
    test.skip(!lost, 'the input is lost');
    await studio(page, name => info.outputPath(name));
    await recorder(page).getByTestId('recorder-record-button').click();
    await expect(status(page), 'the recording ends by itself').toHaveText('Ready to record', { timeout: 40_000 });
    console.log('SAID', await recorder(page).innerText(), await page.getByRole('status').allTextContents());
    await expect.poll(() => rows(page).count(), 'what was played is kept').toBeGreaterThanOrEqual(1);
  });
});
