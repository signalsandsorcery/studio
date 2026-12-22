/**
 * The metronome's switch on Web. The steps and assertions are the shared flow (tests/flows/metronome.ts); this file
 * is Web's adapter: the door is the page's audio API, the preference lives in the browser.
 */
import type { Page } from '@playwright/test';
import { test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseMetronome, type MetronomeHost } from '../flows/metronome';
import { assertMobileBounds, assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

interface BrowserAudioMetronomeApi {
  isMetronomeEnabled?: () => boolean;
  setMetronomeEnabled?: (enabled: boolean) => { success: boolean; enabled: boolean };
}
type Web = { __SAS_BROWSER_AUDIO__?: BrowserAudioMetronomeApi };

/** The app installs its audio object after its own asynchronous start, later than `domcontentloaded`. */
const audioReady = (page: Page) => page.waitForFunction(() => Boolean((window as unknown as Web).__SAS_BROWSER_AUDIO__?.isMetronomeEnabled));

const host = (page: Page): MetronomeHost => ({
  toggle: () => page.getByTestId('web-metronome-toggle'),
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
  },
  // Web's button reads the switch when it is drawn; a switch through the page API shows after a reload.
  buttonFollowsDoor: false,
  sizes: [{ width: 1440, height: 900 }, { width: 390, height: 844 }],
});

test('web-metronome: off by default, switched by the page API and by the button, kept across a reload, inside the window at 1440x900 and 390x844 @web @mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors = await launchStudio(page, { e2eTestMode: true });
  await audioReady(page);

  await exerciseMetronome(page, host(page));

  // The flow ends at the small size: no button of the page is cut off there.
  await assertMobileBounds(page, { maxWidth: 390 });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
