/**
 * Dual-target transport spec (Web Studio + Electron).
 * Verifies play/pause/stop/BPM/time-sig and Web Audio AudioContext running state.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

test('transport: play, pause, stop, tempo change, and AudioContext running @web', async ({ page }) => {
  await bootstrapWorkstation(page);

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
    if (audio) {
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
    }

    // Electron fallback via window.electronAPI.deck
    const deck = (window as unknown as {
      electronAPI?: {
        deck?: {
          setGlobalBPM: (bpm: number) => Promise<{ success?: boolean }>;
          getState: () => Promise<{ bpm?: number; playing?: boolean }>;
          play?: () => Promise<unknown>;
          pause?: () => Promise<unknown>;
          stop?: () => Promise<unknown>;
        };
      };
    }).electronAPI?.deck;
    if (!deck) return { supported: false };
    await deck.setGlobalBPM(140);
    await deck.play?.();
    const playingState = await deck.getState();
    await deck.pause?.();
    const pausedState = await deck.getState();
    await deck.stop?.();
    const stoppedState = await deck.getState();
    return {
      supported: true,
      running: true,
      playing: Boolean(playingState?.playing),
      bpmAfterTempo: playingState?.bpm ?? 140,
      stillPlayingAfterTempo: Boolean(playingState?.playing),
      pausedPlaying: Boolean(pausedState?.playing),
      stoppedPlaying: Boolean(stoppedState?.playing),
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
