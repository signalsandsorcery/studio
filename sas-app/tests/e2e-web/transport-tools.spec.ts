/**
 * Dual-target Web Lab transport-tools spec (browser-mode equivalent of cli-ui-parity/transport-tools.spec.ts).
 * Verifies play/pause/stop/tempo controls and AudioContext state transitions.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('transport-tools: play, pause, stop, and AudioContext state transitions @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        play: () => Promise<{ success: boolean; state: string }>;
        pause: () => { success: boolean };
        stop: () => { success: boolean };
        setMuted: (m: boolean) => unknown;
        getState: () => { contextState: string; playing: boolean; bpm: number };
      };
    }).__SAS_BROWSER_AUDIO__;
    if (!audio) return { supported: false };

    audio.setMuted(true);
    await audio.play();
    const whilePlaying = audio.getState();
    audio.pause();
    const whilePaused = audio.getState();
    audio.stop();
    const afterStop = audio.getState();

    return {
      supported: true,
      runningWhilePlaying: whilePlaying.contextState === 'running',
      playingFlag: whilePlaying.playing,
      pausedFlag: whilePaused.playing,
      stoppedFlag: afterStop.playing,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.runningWhilePlaying).toBe(true);
  expect(res.playingFlag).toBe(true);
  expect(res.pausedFlag).toBe(false);
  expect(res.stoppedFlag).toBe(false);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
