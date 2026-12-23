/**
 * The Recorder panel, by hand: turned on in Settings, a microphone chosen, the scene recorded, and the takes
 * heard and still listed after a reload. The microphone is simulated: one steady tone.
 */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

const RECORDER = '@signalsandsorcery/recorder';
type Lab = {
  electronAPI: { pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[]) => Promise<unknown> } };
  __SAS_BROWSER_AUDIO__: { setMuted: (muted: boolean) => unknown; getState: () => { playing: boolean } };
};

async function simulateMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const devices = new EventTarget() as unknown as MediaDevices;
    Object.assign(devices, {
      enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'desk', label: 'Desk microphone', groupId: '' }],
      getUserMedia: async () => {
        const ctx = new AudioContext();
        const tone = new OscillatorNode(ctx, { frequency: 220 });
        const level = new GainNode(ctx, { gain: 0.3 });
        const out = ctx.createMediaStreamDestination();
        tone.connect(level).connect(out);
        tone.start();
        return out.stream;
      },
    });
    Object.defineProperty(navigator, 'mediaDevices', { value: devices, configurable: true });
  });
}

const openRecorder = async (page: Page) => {
  const section = page.getByTestId('accordion-section-recorder');
  await expect(section).toBeVisible();
  const header = section.locator('[aria-expanded]').first();
  if ((await header.getAttribute('aria-expanded')) === 'false') await header.click();
  await expect(section.getByTestId('recorder-panel')).toBeVisible();
  return section;
};
/** The highest reading of a take's meter in a second and a half, in dB. */
const loudest = (page: Page): Promise<number> => page.evaluate(async (plugin) => {
  let peak = -120;
  for (const until = performance.now() + 1500; performance.now() < until;) {
    const levels = (await (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'getTrackLevels', [])) as Array<{ peakDb: number }>;
    peak = Math.max(peak, ...levels.map((one) => one.peakDb));
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return peak;
}, RECORDER);

test('recorder panel: turned on in Settings it records takes that are heard, and are listed after a reload @web', async ({ page }) => {
  test.setTimeout(100000);
  await simulateMicrophone(page);
  await bootstrapWorkstation(page);
  await expect(page.getByTestId('accordion-section-recorder')).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  // The checkbox itself is hidden under the switch that is drawn for it.
  await page.locator('label').filter({ has: page.getByTestId(`plugin-toggle-${RECORDER}`) }).click();
  await expect(page.getByTestId(`plugin-toggle-${RECORDER}`)).toBeChecked();
  // Web needs no restart for it.
  await expect(page.getByTestId('plugin-restart-modal')).toHaveCount(0);
  await page.getByTestId('settings-done').click();

  let section = await openRecorder(page);
  // The panel leads to where a microphone is chosen.
  await section.getByTestId('recorder-open-audio-settings').click();
  await page.getByTestId('web-microphone-select').selectOption('desk');
  await page.getByTestId('settings-done').click();
  section = await openRecorder(page);
  await expect(section.getByTestId('recorder-input-readout')).toContainText('Desk microphone');

  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.setMuted(false));
  await section.getByTestId('recorder-record-button').click();
  await expect(section.getByTestId('recorder-status')).toContainText('Recording');
  expect(await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.getState().playing)).toBe(true);
  // The first take is cut at the second loop start, as on Desktop: two passes, then a part of the third.
  const seconds = await page.evaluate(async (plugin) => {
    const target = (await (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'getRecordingTargetInfo')) as { bars: number; bpm: number };
    return (target.bars * 4 * 60) / target.bpm;
  }, RECORDER);
  await page.waitForTimeout((2 * seconds + 2.5) * 1000);
  await section.getByTestId('recorder-stop-button').click();
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(2);
  await expect(section.getByTestId('recorder-error')).toHaveCount(0);

  // The take plays by its own button, though it is muted among the others.
  await section.getByTestId('recorder-take-preview').first().click();
  expect(await loudest(page)).toBeGreaterThan(-30);

  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  section = await openRecorder(page);
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(2);
  await expect(section.getByTestId('recorder-take-peak')).toHaveCount(2);
});
