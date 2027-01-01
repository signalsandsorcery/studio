import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { needsRecording } from './this-computer';
import { compose, PARTS, play, silent, tool, type Studio } from './tones';

/**
 * Calibrate with the engine's own click: its output comes back as its input a known time later
 * (SAS_ENGINE_SIMULATED_INPUT), so the answer is known to the frame. Not real: a loudspeaker, a room and a microphone.
 */
const DELAY = 4801;
const asked = process.env.SAS_ENGINE_SIMULATED_INPUT;
type Api = Studio & { electronAPI: { audioDevice: { setInput(id: string): Promise<{ success: boolean }>; getRecordingLatencyOffset(): Promise<{ samples: number; measureAgain?: string }> } } };

test.describe('Calibrate', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  test.beforeAll(() => { process.env.SAS_ENGINE_SIMULATED_INPUT = String(DELAY); });
  test.afterAll(() => { if (asked === undefined) delete process.env.SAS_ENGINE_SIMULATED_INPUT; else process.env.SAS_ENGINE_SIMULATED_INPUT = asked; });

  // The next test's takes would be moved by what was measured here.
  test.afterEach(({ page }) => tool(page, 'input_set_latency', { samples: 0 }));

  test('measures the way from the output to the input to the frame, saves it, and refuses while music plays', async ({ page }, info) => {
    needsRecording();
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const saved = () => page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.getRecordingLatencyOffset());
    expect(await page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.setInput('simulated-input'))).toMatchObject({ success: true });
    await tool(page, 'input_set_latency', { samples: 77 });

    await play(page); // before Settings, which covers the button
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Audio In / Out' } })));
    const calibrate = page.getByTestId('audio-routing-calibrate-button');
    await expect(page.getByTestId('audio-routing-calibrate-about')).toContainText('three short clicks');
    await expect(page.getByTestId('audio-routing-latency-display')).toHaveText('Latency: 77 samples');

    const gain = page.getByTestId('audio-routing-gain-slider'), says = page.locator('.gain-value');
    await gain.focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByText('input gain and auto-set input gain are coming in a later update'), 'this engine has no gain: it is said').toBeVisible();
    await expect(says, 'and the field shows what is in use').toHaveText('0.0 dB');

    const answer = page.getByTestId('audio-routing-calibrate-result');
    await calibrate.click();
    await expect(answer).toContainText('The earlier value stays in use.', { timeout: 20_000 });
    expect((await saved()).samples, 'the earlier value stays').toBe(77);
    test.skip(/^There is no output/.test(await answer.textContent() ?? ''), 'This engine does not measure on its virtual output');
    await expect(answer).toContainText('Stop the playback first');
    await tool(page, 'deck_stop_all', { nonce: Math.random() });
    await silent(page, 'the last note has faded, which the microphone would hear');

    await calibrate.click();
    await expect(answer).toContainText(`${DELAY} samples`, { timeout: 40_000 });
    await expect(page.getByTestId('audio-routing-latency-display')).toHaveText(`Latency: ${DELAY} samples`);
    expect(await saved()).toEqual(expect.objectContaining({ samples: DELAY }));
    expect((await saved()).measureAgain, 'it belongs to the devices in use').toBeUndefined();
  });
});
