/**
 * Unified Web & Electron deck-control spec (uses shared studio-harness).
 * Verifies Play/Stop/Tempo/Mute/Stereo Pan + Web Audio AudioContext running state.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('deck-control: Play/Stop/Tempo/Mute/Pan and AudioContext running @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const result = await page.evaluate(async () => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        setMuted: (m: boolean) => unknown;
        setTempo: (bpm: number) => unknown;
        setMasterPan: (pan: number) => unknown;
        getMasterPan: () => number;
        getState: () => { contextState: string; playing: boolean; bpm: number; muted: boolean };
      };
    }).__SAS_BROWSER_AUDIO__;
    const api = (window as unknown as {
      electronAPI: {
        engine: { play: () => Promise<{ success?: boolean }>; stop: () => Promise<{ success?: boolean }> };
        masterMonitor: { getLevels: () => Promise<{ left: number; right: number }> };
        pluginHost?: {
          invoke: (pluginId: string, method: string, args: unknown[]) => Promise<unknown>;
        };
      };
    }).electronAPI;
    if (!audio) return { supported: false };

    audio.setMuted(false);
    audio.setTempo(128);
    audio.setMasterPan(-1);

    // 0-track Play stays silent (per 578c3e4)
    await api.engine.play();
    let zeroTrackMaxRms = 0;
    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      const lv = await api.masterMonitor.getLevels();
      zeroTrackMaxRms = Math.max(zeroTrackMaxRms, lv.left || 0, lv.right || 0);
    }
    await api.engine.stop();

    // Create a track so audioEngine.syncTracks() registers an active voice source
    const pid = '@signalsandsorcery/drum-generator';
    const created = (await api.pluginHost?.invoke(pid, 'createTrack', [
      { name: 'E2E Kick', role: 'kick' },
    ])) as { id?: string; trackId?: string } | null;
    const trackId = created?.id ?? created?.trackId ?? null;
    if (!trackId || !api.pluginHost) throw new Error('Missing fixture track');
    await api.pluginHost.invoke(pid, 'writeMidiClip', [trackId, {
      notes: [{ pitch: 60, velocity: 95, startBeat: 0, durationBeats: 1 }],
    }]);

    const playRes = await api.engine.play();
    let maxRms = 0;
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const lv = await api.masterMonitor.getLevels();
      maxRms = Math.max(maxRms, lv.left || 0, lv.right || 0);
    }
    const whilePlaying = audio.getState();
    const panAfterSet = audio.getMasterPan();

    audio.setMuted(true);
    await new Promise((r) => setTimeout(r, 120));
    const mutedLv = await api.masterMonitor.getLevels();

    await api.engine.stop();
    await new Promise((r) => setTimeout(r, 120));
    const afterStop = audio.getState();
    audio.setMasterPan(0);
    if (trackId) {
      await api.pluginHost?.invoke(pid, 'deleteTrack', [trackId]);
    }

    return {
      supported: true,
      zeroTrackMaxRms,
      trackCreated: Boolean(trackId),
      playOk: Boolean(playRes?.success),
      contextState: whilePlaying.contextState,
      playing: whilePlaying.playing,
      bpm: whilePlaying.bpm,
      panAfterSet,
      maxRms,
      mutedRms: Math.max(mutedLv.left || 0, mutedLv.right || 0),
      playingAfterStop: afterStop.playing,
    };
  });

  expect(result.supported).toBe(true);
  expect(result.zeroTrackMaxRms).toBe(0);
  expect(result.trackCreated).toBe(true);
  expect(result.playOk).toBe(true);
  expect(result.contextState).toBe('running');
  expect(result.bpm).toBe(128);
  expect(result.panAfterSet).toBe(-1);
  expect(result.maxRms).toBeGreaterThan(0);
  expect(result.mutedRms).toBe(0);
  expect(result.playingAfterStop).toBe(false);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
