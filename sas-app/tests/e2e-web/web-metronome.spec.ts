/**
 * Unified Web Studio E2E spec: browser metronome toggle & localStorage reload persistence.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

interface BrowserAudioMetronomeApi {
  isMetronomeEnabled?: () => boolean;
  setMetronomeEnabled?: (enabled: boolean) => { success: boolean; enabled: boolean };
  toggleMetronome?: () => { success: boolean; enabled: boolean; persisted: boolean };
}

test('web-metronome: default false, toggle persists across reload, and resets cleanly @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  const beforeReload = await page.evaluate(() => {
    const audio = (window as unknown as { __SAS_BROWSER_AUDIO__?: BrowserAudioMetronomeApi })
      .__SAS_BROWSER_AUDIO__;
    if (!audio) return { supported: false };

    const hasApi =
      typeof audio.isMetronomeEnabled === 'function' &&
      typeof audio.setMetronomeEnabled === 'function' &&
      typeof audio.toggleMetronome === 'function';
    if (!hasApi) return { supported: true, hasApi: false };

    const initial = audio.isMetronomeEnabled!();
    const toggled = audio.toggleMetronome!();
    const afterToggle = audio.isMetronomeEnabled!();

    return {
      supported: true,
      hasApi: true,
      initial,
      toggled,
      afterToggle,
    };
  });

  expect(beforeReload.supported).toBe(true);
  expect(beforeReload.hasApi).toBe(true);
  expect(beforeReload.initial).toBe(false);
  expect(beforeReload.toggled).toEqual({ success: true, enabled: true, persisted: true });
  expect(beforeReload.afterToggle).toBe(true);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body', { state: 'visible' });

  const afterReload = await page.evaluate(() => {
    const audio = (window as unknown as { __SAS_BROWSER_AUDIO__?: BrowserAudioMetronomeApi })
      .__SAS_BROWSER_AUDIO__;
    if (!audio?.isMetronomeEnabled || !audio?.setMetronomeEnabled) {
      return { ok: false };
    }
    const persistedEnabled = audio.isMetronomeEnabled();
    const resetRes = audio.setMetronomeEnabled(false);
    const afterReset = audio.isMetronomeEnabled();
    return { ok: true, persistedEnabled, resetRes, afterReset };
  });

  expect(afterReload.ok).toBe(true);
  expect(afterReload.persistedEnabled).toBe(true);
  expect(afterReload.resetRes).toEqual({ success: true, enabled: false });
  expect(afterReload.afterReset).toBe(false);

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
