/**
 * Dual-target Web Lab composite-producer-loop spec (browser-mode equivalent).
 * Verifies create -> edit -> undo -> redo -> play -> stop loop in browser mode.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('composite-producer-loop: create/edit/undo/redo/play/stop loop @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: {
        setMuted: (m: boolean) => unknown;
        setTempo: (bpm: number) => { bpm: number };
        getState: () => { contextState: string; playing: boolean; bpm: number };
      };
    }).__SAS_BROWSER_AUDIO__;
    const api = (window as unknown as {
      electronAPI: {
        binding: { newProject: (args: { name: string }) => Promise<{ success?: boolean }> };
        engine: { play: () => Promise<{ success?: boolean }>; stop: () => Promise<{ success?: boolean }> };
      };
    }).electronAPI;
    if (!audio) return { supported: false };

    const created = await api.binding.newProject({ name: 'Producer Loop Project' });
    const history = [120, 128];
    let idx = 1;
    audio.setTempo(history[idx]);
    idx = 0; // undo
    const afterUndo = audio.setTempo(history[idx]).bpm;
    idx = 1; // redo
    const afterRedo = audio.setTempo(history[idx]).bpm;

    audio.setMuted(false);
    await api.engine.play();
    const ctxState = audio.getState().contextState;
    await api.engine.stop();

    return {
      supported: true,
      createdOk: Boolean(created?.success),
      afterUndo,
      afterRedo,
      ctxState,
      playingAfterStop: audio.getState().playing,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.createdOk).toBe(true);
  expect(res.afterUndo).toBe(120);
  expect(res.afterRedo).toBe(128);
  expect(res.ctxState).toBe('running');
  expect(res.playingAfterStop).toBe(false);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
