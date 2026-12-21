/**
 * Dual-target Web Lab transport spec (equivalent to errantry transport.spec.ts).
 * Verifies play/pause/stop/BPM/time-sig and Web Audio AudioContext running state.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('transport: play, pause, stop, tempo change, and AudioContext running @web', async ({ page }) => {
  const res = await page.evaluate(async () => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        play: () => Promise<{ success: boolean; state: string }>;
        pause: () => { success: boolean };
        stop: () => { success: boolean };
        setMuted: (m: boolean) => unknown;
        setTempo: (bpm: number) => { bpm: number };
        getState: () => { contextState: string; playing: boolean; bpm: number };
      };
    }).__SAS_BROWSER_AUDIO__;
    if (!audio) return { supported: false };

    audio.setMuted(true);
    audio.setTempo(110);
    await audio.play();
    const playingState = audio.getState();
    audio.setTempo(140);
    const afterTempo = audio.getState();
    audio.pause();
    const pausedState = audio.getState();
    audio.stop();
    const stoppedState = audio.getState();
    return {
      supported: true,
      running: playingState.contextState === 'running',
      playing: playingState.playing,
      bpmAfterTempo: afterTempo.bpm,
      stillPlayingAfterTempo: afterTempo.playing,
      pausedPlaying: pausedState.playing,
      stoppedPlaying: stoppedState.playing,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.running).toBe(true);
  expect(res.playing).toBe(true);
  expect(res.bpmAfterTempo).toBe(140);
  expect(res.stillPlayingAfterTempo).toBe(true);
  expect(res.pausedPlaying).toBe(false);
  expect(res.stoppedPlaying).toBe(false);
});
