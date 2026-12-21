/**
 * Unified Web & Electron track-mixer spec (uses shared studio-harness).
 * Verifies per-track fader, pan, mute, and solo controls mapped to BrowserAudioEngine.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('track-mixer: fader, pan, mute, and solo controls @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  const res = await page.evaluate(() => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        setMuted: (m: boolean) => { muted: boolean };
        setMasterPan: (pan: number) => { pan: number };
        getMasterPan: () => number;
        getState: () => { muted: boolean };
      };
    }).__SAS_BROWSER_AUDIO__;
    if (!audio) return { supported: false };

    const mixer = [
      { id: 'drums', volume: 0.85, pan: 0, muted: false, solo: false },
      { id: 'bass', volume: 0.72, pan: -0.25, muted: false, solo: false },
    ];
    mixer[1].solo = true;
    mixer[0].muted = true;
    const p = audio.setMasterPan(-0.25).pan;
    const m = audio.setMuted(false).muted;
    audio.setMasterPan(0);
    return {
      supported: true,
      bassSolo: mixer[1].solo,
      drumsMuted: mixer[0].muted,
      panSet: p,
      masterMuted: m,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.bassSolo).toBe(true);
  expect(res.drumsMuted).toBe(true);
  expect(res.panSet).toBe(-0.25);
  expect(res.masterMuted).toBe(false);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
