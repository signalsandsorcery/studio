/**
 * Unified Web Studio E2E spec: browser metronome toggle & localStorage reload persistence.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import {
  assertMobileBounds,
  assertNoErrorBoundary,
  launchStudio,
} from './helpers/studio-harness';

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
  // The app installs its audio object after its own asynchronous start, later than `domcontentloaded`.
  await page.waitForFunction(() => Boolean(
    (window as unknown as { __SAS_BROWSER_AUDIO__?: BrowserAudioMetronomeApi }).__SAS_BROWSER_AUDIO__?.isMetronomeEnabled,
  ));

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

test('web-metronome-ui: web-metronome-toggle toggles aria-pressed, persists reload, and fits 1440x900 & 390x844 @web @mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors = await launchStudio(page, { e2eTestMode: true });

  const toggleBtn = page.getByTestId('web-metronome-toggle');
  await expect(toggleBtn).toBeVisible();
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');

  const desktopBox = await toggleBtn.boundingBox();
  expect(desktopBox).not.toBeNull();
  expect(desktopBox!.x).toBeGreaterThanOrEqual(0);
  expect(desktopBox!.x + desktopBox!.width).toBeLessThanOrEqual(1440);
  await assertMobileBounds(page, { maxWidth: 1440 });

  await toggleBtn.click();
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('body', { state: 'visible' });

  const toggleAfterReload = page.getByTestId('web-metronome-toggle');
  await expect(toggleAfterReload).toBeVisible();
  await expect(toggleAfterReload).toHaveAttribute('aria-pressed', 'true');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(toggleAfterReload).toBeVisible();

  const mobileBox = await toggleAfterReload.boundingBox();
  expect(mobileBox).not.toBeNull();
  expect(mobileBox!.x).toBeGreaterThanOrEqual(0);
  expect(mobileBox!.x + mobileBox!.width).toBeLessThanOrEqual(390);
  await assertMobileBounds(page, { maxWidth: 390 });

  await toggleAfterReload.click();
  await expect(toggleAfterReload).toHaveAttribute('aria-pressed', 'false');

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
