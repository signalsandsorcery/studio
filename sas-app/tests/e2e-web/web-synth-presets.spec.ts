/**
 * Unified Web Studio E2E spec for Web Poly Synth, 18 curated presets, and Web Audio activity.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('web-synth-presets: 6 categories, 18 presets, Web Poly Synth, audition, and RMS activity @web', async ({ page }) => {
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
        masterMonitor: { getLevels: () => Promise<{ left: number; right: number }> };
        pluginHost?: {
          invoke: (pluginId: string, method: string, args: unknown[]) => Promise<unknown>;
        };
      };
    }).electronAPI;

    if (!audio || !api.pluginHost) return { supported: false };

    const synthPid = '@signalsandsorcery/synth-generator';
    const categories = (await api.pluginHost.invoke(synthPid, 'getPresetCategories', [])) as string[];
    const presets = (await api.pluginHost.invoke(synthPid, 'getPluginPresets', [])) as Array<{
      id: string;
      name: string;
      category: string;
    }>;
    const instruments = (await api.pluginHost.invoke(synthPid, 'getAvailableInstruments', [])) as Array<{
      id: string;
      pluginId: string;
      name: string;
      presetCount?: number;
    }>;

    const bassPreset = presets.find((p) => p.category.toLowerCase().startsWith('bass'));
    const keysPreset = presets.find((p) => p.category.toLowerCase().startsWith('key'));

    const previewBass = bassPreset
      ? ((await api.pluginHost.invoke(synthPid, 'previewPreset', [bassPreset.id])) as { success?: boolean; presetId?: string | null })
      : null;
    const auditionKeys = keysPreset
      ? ((await api.pluginHost.invoke(synthPid, 'auditionPreset', [keysPreset.id])) as { success?: boolean; presetId?: string | null })
      : null;

    audio.setMuted(false);

    // 0-track Play must stay silent
    await api.engine.play();
    let zeroTrackMaxRms = 0;
    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      const lv = await api.masterMonitor.getLevels();
      zeroTrackMaxRms = Math.max(zeroTrackMaxRms, lv.left || 0, lv.right || 0);
    }
    await api.engine.stop();

    // Add a bass/synth track and verify real Web Audio activity
    const bassPid = '@signalsandsorcery/bass-generator';
    const created = (await api.pluginHost.invoke(bassPid, 'createTrack', [
      { name: 'E2E Web Bass', role: 'bass' },
    ])) as { id?: string; trackId?: string } | null;
    const trackId = created?.id ?? created?.trackId ?? null;
    if (!trackId || !api.pluginHost) throw new Error('Missing fixture track');
    await api.pluginHost.invoke(bassPid, 'writeMidiClip', [trackId, {
      notes: [{ pitch: 36, velocity: 95, startBeat: 0, durationBeats: 1 }],
    }]);

    const playRes = await api.engine.play();
    let maxRms = 0;
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const lv = await api.masterMonitor.getLevels();
      maxRms = Math.max(maxRms, lv.left || 0, lv.right || 0);
    }
    const whilePlaying = audio.getState();

    await api.engine.stop();
    await new Promise((r) => setTimeout(r, 100));
    const afterStop = audio.getState();
    if (trackId) {
      await api.pluginHost.invoke(bassPid, 'deleteTrack', [trackId]);
    }

    return {
      supported: true,
      categories,
      presetCount: presets.length,
      distinctPresetIds: new Set(presets.map((p) => p.id)).size,
      instruments,
      previewBassOk: Boolean(previewBass?.success),
      previewBassId: previewBass?.presetId ?? null,
      auditionKeysOk: Boolean(auditionKeys?.success),
      auditionKeysId: auditionKeys?.presetId ?? null,
      zeroTrackMaxRms,
      trackCreated: Boolean(trackId),
      playOk: Boolean(playRes?.success),
      contextState: whilePlaying.contextState,
      maxRms,
      playingAfterStop: afterStop.playing,
    };
  });

  expect(result.supported).toBe(true);
  const webPoly = result.instruments?.find((i) => i.pluginId === 'web-synth');
  expect(webPoly).toMatchObject({
    pluginId: 'web-synth',
    name: 'Web Poly Synth',
    presetCount: 18,
  });
  if (result.instruments?.[0]?.pluginId === 'Surge XT') {
    expect(result.categories).toEqual(expect.arrayContaining(['Basses', 'Leads', 'Pads', 'Keys']));
    expect(result.presetCount).toBeGreaterThanOrEqual(600);
    expect(result.distinctPresetIds).toBe(result.presetCount);
  } else {
    expect(result.categories).toEqual(['bass', 'lead', 'pad', 'keys', 'arp', 'ensemble']);
    expect(result.presetCount).toBe(18);
    expect(result.distinctPresetIds).toBe(18);
  }
  expect(result.previewBassOk).toBe(true);
  expect(result.auditionKeysOk).toBe(true);
  expect(result.zeroTrackMaxRms).toBe(0);
  expect(result.trackCreated).toBe(true);
  expect(result.playOk).toBe(true);
  expect(result.contextState).toBe('running');
  expect(result.maxRms).toBeGreaterThan(0);
  expect(result.playingAfterStop).toBe(false);

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
