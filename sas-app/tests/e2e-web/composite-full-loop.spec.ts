/**
 * Dual-target Web Lab composite-full-loop spec (browser-mode equivalent).
 * End-to-end: new project -> play Web Audio -> verify RMS>0 -> stop -> reload persistence.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('composite-full-loop: create project, play/stop audio, persist across reload @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const run = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        binding: {
          newProject: (args: { name: string }) => Promise<{ success?: boolean }>;
          getState: () => Promise<{ state?: string }>;
        };
        engine: { play: () => Promise<{ success?: boolean }>; stop: () => Promise<{ success?: boolean }> };
        masterMonitor: { getLevels: () => Promise<{ left: number; right: number }> };
      };
    }).electronAPI;
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: { setMuted: (m: boolean) => unknown; getState: () => { contextState: string; playing: boolean } };
    }).__SAS_BROWSER_AUDIO__;
    if (!audio) return { supported: false };

    const created = await api.binding.newProject({ name: 'Full Loop Web Project' });
    const bound = await api.binding.getState();

    audio.setMuted(false);
    await api.engine.play();
    let maxRms = 0;
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const lv = await api.masterMonitor.getLevels();
      maxRms = Math.max(maxRms, lv.left || 0, lv.right || 0);
    }
    const ctxState = audio.getState().contextState;
    await api.engine.stop();
    return {
      supported: true,
      createdOk: Boolean(created?.success),
      boundState: bound?.state ?? null,
      ctxState,
      maxRms,
      playingAfterStop: audio.getState().playing,
    };
  });

  expect(run.supported).toBe(true);
  expect(run.createdOk).toBe(true);
  expect(run.boundState).toBe('BOUND_CONNECTED');
  expect(run.ctxState).toBe('running');
  // Empty project (0 tracks) must stay silent — matches Electron & Steve's 0-track silence fix (578c3e4).
  expect(run.maxRms).toBe(0);
  expect(run.playingAfterStop).toBe(false);

  await page.reload({ waitUntil: 'domcontentloaded' });
  const persisted = await page.evaluate(() => {
    try {
      const raw = localStorage.getItem('studio:v2:guest:sas-browser-projects');
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) && arr.length > 0;
    } catch {
      return false;
    }
  });
  expect(persisted).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
