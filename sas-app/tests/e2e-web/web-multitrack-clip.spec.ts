/**
 * Unified Web Studio E2E spec: 4-track simultaneous playback (Drums + Bass + Synth + Pad)
 * stays finite, clip-bounded (peak <= 1.05), and silences cleanly on stop.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('web-multitrack-clip: 4-track simultaneous playback stays finite, <= 1.05 peak, and silences on stop @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  const result = await page.evaluate(async () => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        setMuted: (m: boolean) => unknown;
        getState: () => { contextState: string; playing: boolean };
      };
    }).__SAS_BROWSER_AUDIO__;
    const api = (window as unknown as {
      electronAPI: {
        engine: { play: () => Promise<{ success?: boolean }>; stop: () => Promise<{ success?: boolean }> };
        masterMonitor: {
          getLevels: () => Promise<{
            left: number;
            right: number;
            peakLeft?: number;
            peakRight?: number;
            leftDb: number;
            rightDb: number;
            active: boolean;
          }>;
        };
        pluginHost?: {
          invoke: (pluginId: string, method: string, args: unknown[]) => Promise<unknown>;
        };
      };
    }).electronAPI;

    if (!audio || !api.pluginHost) return { supported: false };

    const specs = [
      { pid: '@signalsandsorcery/drum-generator', name: 'E2E Kick', role: 'kick' },
      { pid: '@signalsandsorcery/bass-generator', name: 'E2E Bass', role: 'bass' },
      { pid: '@signalsandsorcery/synth-generator', name: 'E2E Lead', role: 'lead' },
      { pid: '@signalsandsorcery/pad-generator', name: 'E2E Pad', role: 'pad' },
    ];

    const created: Array<{ pid: string; id: string }> = [];
    for (const s of specs) {
      const res = (await api.pluginHost.invoke(s.pid, 'createTrack', [
        { name: s.name, role: s.role },
      ])) as { id?: string; trackId?: string } | null;
      const id = res?.id ?? res?.trackId ?? null;
      if (!id) throw new Error('Missing fixture track');
      await api.pluginHost.invoke(s.pid, 'writeMidiClip', [id, {
        notes: [{ pitch: { kick: 60, bass: 36, lead: 64, pad: 55 }[s.role], velocity: 90, startBeat: 0, durationBeats: 1 }],
      }]);
      created.push({ pid: s.pid, id });
    }

    audio.setMuted(false);
    const playRes = await api.engine.play();

    let allFinite = true;
    let maxRms = 0;
    let maxPeak = 0;
    for (let i = 0; i < 16; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const lv = await api.masterMonitor.getLevels();
      const pkL = lv.peakLeft ?? lv.left;
      const pkR = lv.peakRight ?? lv.right;
      if (
        !Number.isFinite(lv.left) ||
        !Number.isFinite(lv.right) ||
        !Number.isFinite(pkL) ||
        !Number.isFinite(pkR) ||
        !Number.isFinite(lv.leftDb) ||
        !Number.isFinite(lv.rightDb)
      ) {
        allFinite = false;
      }
      maxRms = Math.max(maxRms, lv.left || 0, lv.right || 0);
      maxPeak = Math.max(maxPeak, pkL || 0, pkR || 0);
    }

    const whilePlaying = audio.getState();
    await api.engine.stop();
    await new Promise((r) => setTimeout(r, 120));
    const afterStop = audio.getState();
    const stoppedLv = await api.masterMonitor.getLevels();

    for (const c of created) {
      await api.pluginHost.invoke(c.pid, 'deleteTrack', [c.id]);
    }

    return {
      supported: true,
      trackCount: created.length,
      playOk: Boolean(playRes?.success),
      contextState: whilePlaying.contextState,
      allFinite,
      maxRms,
      maxPeak,
      playingAfterStop: afterStop.playing,
      stoppedActive: stoppedLv.active,
      stoppedPeak: Math.max(stoppedLv.peakLeft ?? stoppedLv.left, stoppedLv.peakRight ?? stoppedLv.right),
    };
  });

  expect(result.supported).toBe(true);
  expect(result.trackCount).toBe(4);
  expect(result.playOk).toBe(true);
  expect(result.contextState).toBe('running');
  expect(result.allFinite).toBe(true);
  expect(result.maxRms).toBeGreaterThan(0);
  expect(result.maxPeak).toBeGreaterThan(0);
  expect(result.maxPeak).toBeLessThanOrEqual(1.05);
  expect(result.playingAfterStop).toBe(false);
  expect(result.stoppedActive).toBe(false);
  expect(result.stoppedPeak).toBe(0);

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
