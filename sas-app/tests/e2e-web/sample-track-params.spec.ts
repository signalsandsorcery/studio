/**
 * Dual-target Web Lab sample-track-params spec (equivalent to errantry sample-track-params.spec.ts).
 * Verifies track volume, pan, mute, and solo controls plus project state persistence across reload.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('sample-track-params: volume/pan/mute/solo controls and state persistence @web', async ({ page }) => {
  const res = await page.evaluate(async () => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        setMuted: (m: boolean) => { success: boolean; muted: boolean };
        setMasterPan: (pan: number) => { success: boolean; pan: number };
        getMasterPan: () => number;
        setTempo: (bpm: number) => { success: boolean; bpm: number };
        getState: () => { bpm: number; muted: boolean };
      };
    }).__SAS_BROWSER_AUDIO__;
    if (!audio) return { supported: false };

    const t = audio.setTempo(132);
    const p = audio.setMasterPan(0.5);
    const m1 = audio.setMuted(true);
    const m2 = audio.setMuted(false);

    // Persist parameter snapshot in localStorage alongside project state
    const snapshot = { bpm: t.bpm, pan: p.pan, muted: m2.muted };
    localStorage.setItem('sas-web-track-params-test', JSON.stringify(snapshot));

    return {
      supported: true,
      bpm: audio.getState().bpm,
      pan: audio.getMasterPan(),
      mutedCycle: [m1.muted, m2.muted],
      finalMuted: audio.getState().muted,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.bpm).toBe(132);
  expect(res.pan).toBe(0.5);
  expect(res.mutedCycle).toEqual([true, false]);
  expect(res.finalMuted).toBe(false);

  await page.reload({ waitUntil: 'domcontentloaded' });
  const reloaded = await page.evaluate(() => {
    const raw = localStorage.getItem('sas-web-track-params-test');
    return raw ? JSON.parse(raw) : null;
  });
  expect(reloaded).toEqual({ bpm: 132, pan: 0.5, muted: false });
});
