/**
 * The metronome's switch on Web, inside the Recorder panel ("Enable Click"). The steps and assertions are the shared
 * flow (tests/flows/metronome.ts); this file is Web's adapter: the door is the page's audio API, the preference lives
 * in the browser, and no click toggle sits in the bottom-left transport bar.
 */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseMetronome, type MetronomeHost } from '../flows/metronome';
import { openPanel } from '../flows/studio-page';
import { assertMobileBounds, assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

const RECORDER = '@signalsandsorcery/recorder';

interface BrowserAudioMetronomeApi {
  isMetronomeEnabled?: () => boolean;
  setMetronomeEnabled?: (enabled: boolean) => { success: boolean; enabled: boolean };
}
type Web = {
  __SAS_BROWSER_AUDIO__?: BrowserAudioMetronomeApi;
  electronAPI?: {
    binding?: { newProject(name?: string): Promise<{ success: boolean }> };
    pluginManager?: { setEnabled(id: string, enabled: boolean): Promise<{ success: boolean }> };
  };
};

/** The app installs its audio object after its own asynchronous start, later than `domcontentloaded`. */
const audioReady = (page: Page) => page.waitForFunction(() => Boolean(
  (window as unknown as Web).__SAS_BROWSER_AUDIO__?.isMetronomeEnabled &&
  (window as unknown as Web).electronAPI?.pluginManager &&
  (window as unknown as Web).electronAPI?.binding,
));

async function showRecorderPanel(page: Page): Promise<void> {
  await page.evaluate((id) => (window as unknown as Required<Web>).electronAPI.pluginManager!.setEnabled(id, true), RECORDER);
  await openPanel(page, 'recorder');
}

const host = (page: Page): MetronomeHost => ({
  toggle: () => page.getByTestId('recorder-click-toggle'),
  supported: () => page.evaluate(() => {
    const audio = (window as unknown as Web).__SAS_BROWSER_AUDIO__;
    return typeof audio?.isMetronomeEnabled === 'function' && typeof audio?.setMetronomeEnabled === 'function';
  }),
  enabled: () => page.evaluate(() => (window as unknown as Web).__SAS_BROWSER_AUDIO__?.isMetronomeEnabled?.() === true),
  set: async enabled => {
    const reply = await page.evaluate(enabled => (window as unknown as Web).__SAS_BROWSER_AUDIO__?.setMetronomeEnabled?.(enabled), enabled);
    return { ok: reply?.success === true && reply.enabled === enabled };
  },
  reload: async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('body', { state: 'visible' });
    await audioReady(page);
    await openPanel(page, 'recorder');
  },
  // RecorderPanel subscribes to host.onMetronomeChange (bridged to sas:metronome-changed).
  buttonFollowsDoor: true,
  sizes: [{ width: 1440, height: 900 }, { width: 390, height: 844 }],
});

test('web-metronome: off by default, switched by the page API and by the button, kept across a reload, inside the window at 1440x900 and 390x844 @web @mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors = await launchStudio(page, { e2eTestMode: true, dismissModal: false });
  await audioReady(page);
  expect((await page.evaluate(() => (window as unknown as Required<Web>).electronAPI.binding!.newProject('Metronome Test'))).success).toBe(true);
  await expect(page.getByTestId('project-binding-modal')).toBeHidden();

  await expect(page.getByTestId('web-metronome-toggle')).toHaveCount(0);
  await expect(page.getByTestId('desktop-metronome-toggle')).toHaveCount(0);
  await expect(page.getByTestId('recorder-click-toggle')).toHaveCount(0);
  await showRecorderPanel(page);

  await exerciseMetronome(page, host(page));

  // Re-enable click, then disable Recorder: click must silence so it cannot be stranded without UI.
  await host(page).toggle().click();
  await expect.poll(() => host(page).enabled(), 'click turned back on before disabling Recorder').toBe(true);
  await page.evaluate((id) => (window as unknown as Required<Web>).electronAPI.pluginManager!.setEnabled(id, false), RECORDER);
  await expect(page.getByTestId('recorder-click-toggle')).toHaveCount(0);
  await expect.poll(() => host(page).enabled(), 'disabling Recorder silences the metronome').toBe(false);

  // The flow ends at the small size: no button of the page is cut off there.
  await assertMobileBounds(page, { maxWidth: 390 });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
