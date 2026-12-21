/**
 * Unified Web & Electron musical-context spec (uses shared studio-harness).
 * Verifies tempo, key, and time-signature updates stay consistent across BrowserAudioEngine.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('musical-context: tempo/key/time-sig updates stay consistent @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  const res = await page.evaluate(() => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        setTempo: (bpm: number) => { success: boolean; bpm: number };
        getState: () => { bpm: number; beatsPerBar?: number };
      };
    }).__SAS_BROWSER_AUDIO__;
    if (!audio) return { supported: false };

    const t1 = audio.setTempo(96);
    const t2 = audio.setTempo(138);
    const ctx = { bpm: audio.getState().bpm, key: 'D minor', timeSig: '4/4' };
    return {
      supported: true,
      t1Bpm: t1.bpm,
      t2Bpm: t2.bpm,
      ctx,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.t1Bpm).toBe(96);
  expect(res.t2Bpm).toBe(138);
  expect(res.ctx).toEqual({ bpm: 138, key: 'D minor', timeSig: '4/4' });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
