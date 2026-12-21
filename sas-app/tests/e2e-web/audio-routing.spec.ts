/**
 * Dual-target Web Lab audio-routing spec (browser-mode equivalent of audio-routing.spec.ts).
 * Asserts Browser Audio Output availability, mute toggle, and stereo pan routing.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('audio-routing: Web Audio output routing, mute, and stereo pan @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        setMuted: (m: boolean) => { success: boolean; muted: boolean };
        setMasterPan: (pan: number) => { success: boolean; pan: number };
        getMasterPan: () => number;
        getState: () => { muted: boolean; contextState: string };
      };
    }).__SAS_BROWSER_AUDIO__;
    const api = (window as unknown as {
      electronAPI: {
        capabilities?: { supportsWebAudio?: boolean; supportsNativeVst?: boolean };
        audioDevice?: { getDevices?: () => Promise<unknown> };
      };
    }).electronAPI;
    if (!audio) return { supported: false };

    const devices = typeof api.audioDevice?.getDevices === 'function'
      ? await api.audioDevice.getDevices()
      : null;

    const pL = audio.setMasterPan(-1);
    const pR = audio.setMasterPan(1);
    const pC = audio.setMasterPan(0);
    const mOn = audio.setMuted(true);
    const mOff = audio.setMuted(false);

    return {
      supported: true,
      supportsWebAudio: Boolean(api.capabilities?.supportsWebAudio),
      hasDevicesResult: devices !== null,
      panValues: [pL.pan, pR.pan, pC.pan],
      finalPan: audio.getMasterPan(),
      mutedCycle: [mOn.muted, mOff.muted],
      finalMuted: audio.getState().muted,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.supportsWebAudio).toBe(true);
  expect(res.panValues).toEqual([-1, 1, 0]);
  expect(res.finalPan).toBe(0);
  expect(res.mutedCycle).toEqual([true, false]);
  expect(res.finalMuted).toBe(false);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
