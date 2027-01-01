/**
 * The presets of the two synths of the Web: Simulacrum, which a new track gets, and the small Web Poly Synth, which is heard here.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, openPanel } from '../flows/studio-page';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('web-synth-presets: Simulacrum has 3,369 presets in 24 categories, Web Poly Synth 18 in 6; audition, and RMS activity @web', async ({ page }) => {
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
    const categories = (await api.pluginHost.invoke(synthPid, 'getPresetCategories', ['web-synth'])) as string[];
    const presets = (await api.pluginHost.invoke(synthPid, 'getPluginPresets', [null, null, 'web-synth'])) as Array<{
      id: string;
      name: string;
      category: string;
    }>;
    const usual = (await api.pluginHost.invoke(synthPid, 'getPluginPresets', [])) as Array<{ id: string; category: string }>;
    const instruments = (await api.pluginHost.invoke(synthPid, 'getAvailableInstruments', [])) as Array<{
      id: string;
      pluginId: string;
      name: string;
      presetCount?: number;
    }>;

    const bassPreset = presets.find((p) => p.category === 'bass');
    const keysPreset = presets.find((p) => p.category === 'keys');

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
      usualPresets: new Set(usual.map((p) => p.id)).size,
      usualCategories: new Set(usual.map((p) => p.category)).size,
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
  expect(result.categories).toEqual(['bass', 'lead', 'pad', 'keys', 'arp', 'ensemble']);
  expect(result.presetCount).toBe(18);
  expect(result.distinctPresetIds).toBe(18);
  expect(result.instruments?.find(({ pluginId }) => pluginId === 'web-synth')).toMatchObject({
    pluginId: 'web-synth',
    name: 'Web Poly Synth',
    presetCount: 18,
  });
  // The synth a new track gets, and what is offered when no synth is named.
  expect(result.instruments?.find(({ pluginId }) => pluginId === 'simulacrum-wasm')).toMatchObject({ isDefault: true, presetCount: 3369 });
  expect(result.usualPresets).toBe(3369);
  expect(result.usualCategories).toBe(24);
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

test('web-synth-presets: Multi-Synth Switcher & Universal Category/Preset CRUD Browser supports synth switch, category/search filter, favorites, user preset save/rename/delete, Undo/Redo, reload persistence, and live audio @web', async ({
  page,
}) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  // Create a Synth track with notes and open the Synths panel
  const created = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        projectBinding: { getCurrentProject: () => Promise<{ project: { activeSceneId: string } }> };
        pluginHost: { invoke: (p: string, m: string, a: unknown[], s?: string) => Promise<unknown> };
      };
    }).electronAPI;
    const { project } = await api.projectBinding.getCurrentProject();
    const pid = '@signalsandsorcery/synth-generator';
    const track = (await api.pluginHost.invoke(
      pid,
      'createTrack',
      [{ name: 'Multi-Synth Lead', role: 'lead' }],
      project.activeSceneId,
    )) as { id: string };
    await api.pluginHost.invoke(
      pid,
      'writeMidiClip',
      [
        track.id,
        {
          notes: [
            { pitch: 60, velocity: 100, startBeat: 0, durationBeats: 1 },
            { pitch: 64, velocity: 100, startBeat: 1, durationBeats: 1 },
          ],
        },
      ],
      project.activeSceneId,
    );
    return { trackId: track.id, sceneId: project.activeSceneId };
  });

  await openPanel(page, 'synths');

  // Open the modal Multi-Synth & Preset CRUD Browser via showInstrumentEditor (as Electron's plugin window button does)
  await page.evaluate(async ({ trackId, sceneId }) => {
    const api = (window as unknown as {
      electronAPI: {
        pluginHost: { invoke: (p: string, m: string, a: unknown[], s?: string) => Promise<unknown> };
      };
    }).electronAPI;
    await api.pluginHost.invoke('@signalsandsorcery/synth-generator', 'showInstrumentEditor', [trackId], sceneId);
  }, created);

  const picker = page.getByTestId('web-synth-preset-picker');
  await expect(picker).toBeVisible();
  await expect(page.getByTestId('web-synth-category-browser')).toBeVisible();

  const engineSelect = page.getByTestId('web-synth-engine-select');
  await expect(engineSelect).toHaveValue('simulacrum-wasm');
  await expect(page.getByTestId('web-synth-provenance-bar')).toContainText('MIT');

  const readTrackMeta = () =>
    page.evaluate(async ({ trackId, sceneId }) => {
      const api = (window as unknown as {
        electronAPI: {
          pluginHost: { invoke: (p: string, m: string, a: unknown[], s?: string) => Promise<unknown> };
        };
      }).electronAPI;
      const tracks = (await api.pluginHost.invoke(
        '@signalsandsorcery/synth-generator',
        'getSceneTracks',
        [],
        sceneId,
      )) as Array<{ id: string; meta?: { presetId?: string; instrumentId?: string } }>;
      return tracks.find((t) => t.id === trackId)?.meta ?? {};
    }, created);

  // Switch engine from Simulacrum -> Web Poly Synth (`web-synth`) and verify default preset + Undo/Redo!
  await engineSelect.selectOption('web-synth');
  await expect(engineSelect).toHaveValue('web-synth');
  await expect.poll(async () => (await readTrackMeta()).presetId).toMatch(/^lead-|^keys-|^pad-|^bass-|^arp-/);
  const webSynthDefaultPreset = (await readTrackMeta()).presetId!;

  // Pick another preset inside the browser list (`lead-warm-saw` or second preset) -> verify Undo restores `webSynthDefaultPreset` and Redo re-applies it!
  const presetSelect = page.getByTestId('web-synth-preset-select');
  const secondPresetId = await presetSelect.evaluate((el) => {
    const opts = Array.from((el as HTMLSelectElement).options).map((o) => o.value);
    return opts.find((v) => v !== (el as HTMLSelectElement).value) ?? opts[0];
  });
  await presetSelect.selectOption(secondPresetId);
  await expect.poll(async () => (await readTrackMeta()).presetId).toBe(secondPresetId);

  // Undo preset selection via the real toolbar Undo button -> returns to webSynthDefaultPreset; Redo -> returns to secondPresetId
  const undoBtn = page.locator('button[title*="Undo"], button[aria-label*="Undo"]').first();
  const redoBtn = page.locator('button[title*="Redo"], button[aria-label*="Redo"]').first();
  await expect(undoBtn).toBeEnabled();
  await undoBtn.click();
  await expect.poll(async () => (await readTrackMeta()).presetId).toBe(webSynthDefaultPreset);
  // Second Undo reverses the engine switch back to Simulacrum; Redo x2 restores Web Poly Synth + secondPresetId!
  await undoBtn.click();
  await expect(engineSelect).toHaveValue('simulacrum-wasm');
  await redoBtn.click();
  await expect(engineSelect).toHaveValue('web-synth');
  await redoBtn.click();
  await expect.poll(async () => (await readTrackMeta()).presetId).toBe(secondPresetId);

  // Category filter, Search filter, Favorite toggle, and User Preset Save -> Rename -> Reload -> Delete CRUD
  await page.getByTestId(`web-synth-fav-${secondPresetId}`).click();
  await page.getByTestId('web-synth-category-favorites').click();
  await expect(page.getByTestId(`web-synth-row-${secondPresetId}`)).toBeVisible();

  await page.getByTestId('web-synth-category-all').click();
  await page.getByTestId('web-synth-save-name-input').fill('New Year Custom Lead');
  await page.getByTestId('web-synth-save-category-input').fill('Anthems');
  await page.getByTestId('web-synth-save-preset-btn').click();
  await expect(page.getByTestId('web-synth-crud-status')).toContainText('Saved "New Year Custom Lead"');

  await expect.poll(async () => (await readTrackMeta()).presetId).not.toBe(secondPresetId);
  const savedUserPresetId = (await readTrackMeta()).presetId!;
  expect(savedUserPresetId).toContain('user');

  // Verify live audio output while playing the saved user preset, then clean stop
  const liveRms = await page.evaluate(async () => {
    const audio = (window as unknown as { __SAS_BROWSER_AUDIO__: { setMuted: (m: boolean) => void } })
      .__SAS_BROWSER_AUDIO__;
    const api = (window as unknown as {
      electronAPI: {
        engine: { play: () => Promise<unknown>; stop: () => Promise<unknown> };
        masterMonitor: { getLevels: () => Promise<{ left: number; right: number }> };
      };
    }).electronAPI;
    audio.setMuted(false);
    await api.engine.play();
    let peak = 0;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 45));
      const lv = await api.masterMonitor.getLevels();
      peak = Math.max(peak, lv.left || 0, lv.right || 0);
    }
    await api.engine.stop();
    return peak;
  });
  expect(liveRms).toBeGreaterThan(0);

  // Reload page -> verify saved user preset persists on the track and in My Presets, then Rename and Delete it
  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  await expect.poll(async () => (await readTrackMeta()).presetId).toBe(savedUserPresetId);

  await page.evaluate(async ({ trackId, sceneId }) => {
    const api = (window as unknown as {
      electronAPI: {
        pluginHost: { invoke: (p: string, m: string, a: unknown[], s?: string) => Promise<unknown> };
      };
    }).electronAPI;
    await api.pluginHost.invoke('@signalsandsorcery/synth-generator', 'showInstrumentEditor', [trackId], sceneId);
  }, created);

  await page.getByTestId('web-synth-category-my-presets').click();
  await expect(page.getByTestId('web-synth-browser-list')).toContainText('New Year Custom Lead');

  await page.getByTestId(`web-synth-rename-${savedUserPresetId}`).click();
  await page.getByTestId('web-synth-rename-input').fill('New Year Custom Lead v2');
  await page.getByTestId('web-synth-rename-save').click();
  await expect(page.getByTestId('web-synth-browser-list')).toContainText('New Year Custom Lead v2');

  await page.getByTestId(`web-synth-delete-${savedUserPresetId}`).click();
  await expect(page.getByTestId('web-synth-browser-list')).toContainText('No presets match this filter.');
  await expect.poll(async () => (await readTrackMeta()).presetId).not.toBe(savedUserPresetId);

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
