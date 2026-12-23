/**
 * A Web Play that cannot work says why and leaves the deck on Play. A browser without Web Audio is the failure
 * that needs no test hook. Two layers answer, and both must have words:
 *  - the engine itself, asked directly: browserAudioEngine's playFailure;
 *  - the Play button: the engine status is "error", so the workstation's readiness guard refuses the press
 *    before the deck is asked, and shows the engine's reason (contexts/system-readiness.ts).
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('play-failure: Play with no Web Audio shows why and the deck stays on Play @web', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    delete w.AudioContext;
    delete w.webkitAudioContext;
  });
  const errors = await launchStudio(page, { e2eTestMode: true });

  const reply = await page.evaluate(async () => {
    const audio = (window as unknown as { __SAS_BROWSER_AUDIO__?: { play: () => Promise<Record<string, unknown>> } })
      .__SAS_BROWSER_AUDIO__;
    return audio ? audio.play() : null;
  });
  expect(reply).toMatchObject({ success: false, state: 'unsupported', error: expect.stringMatching(/Web Audio/) });

  const play = page.getByTestId('deck-play-button');
  await play.click();
  await expect(page.getByText('Cannot play yet').first()).toBeVisible();
  await expect(page.getByText(/This browser has no Web Audio/).first()).toBeVisible();
  await expect(play).toHaveAttribute('title', 'Play');
  // The status pill agrees with the refusal: it never reads "All Systems Connected" here.
  await expect(page.getByTestId('connection-status-pill')).toHaveAttribute('aria-label', 'Connection Error');
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
