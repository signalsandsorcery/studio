/**
 * Unified Web & Electron deck-error spec (uses shared studio-harness).
 * Verifies invalid deck actions return clean typed errors with zero uncaught exceptions.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('deck-error: invalid tempo/pan/action handled cleanly without uncaught exceptions @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        setTempo: (bpm: number) => { success: boolean; bpm: number };
        setMasterPan: (pan: number) => { success: boolean; pan: number };
        getState: () => { bpm: number };
      };
    }).__SAS_BROWSER_AUDIO__;
    if (!audio) return { supported: false };

    const before = audio.getState().bpm;
    const badTempo = audio.setTempo(Number.NaN);
    const outOfRangeTempo = audio.setTempo(99999);
    const clampedLeft = audio.setMasterPan(-5);
    const clampedRight = audio.setMasterPan(5);
    audio.setMasterPan(0);

    return {
      supported: true,
      before,
      afterBadTempo: badTempo.bpm,
      afterHugeTempo: outOfRangeTempo.bpm,
      clampedLeft: clampedLeft.pan,
      clampedRight: clampedRight.pan,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.afterBadTempo).toBe(res.before);
  expect(res.afterHugeTempo).toBe(res.before);
  expect(res.clampedLeft).toBe(-1);
  expect(res.clampedRight).toBe(1);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
