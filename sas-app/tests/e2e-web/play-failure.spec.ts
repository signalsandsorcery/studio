/**
 * A failed Web Play says why (browserAudioEngine playFailure -> DeckContext's "Playback Failed" toast) and leaves the
 * deck on Play. A browser without Web Audio is the failure that needs no test hook.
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
  await expect(page.getByText(/This browser cannot play audio/).first()).toBeVisible();
  await expect(play).toHaveAttribute('title', 'Play');
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
