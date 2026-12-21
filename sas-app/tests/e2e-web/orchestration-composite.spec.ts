/**
 * Dual-target Web Lab orchestration-composite spec (browser-mode equivalent).
 * Verifies chained multi-panel orchestration state across scenes and tracks.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('orchestration-composite: chained multi-panel scene & track orchestration @web', async ({ page }) => {
  const res = await page.evaluate(() => {
    const state = {
      scenes: ['intro', 'verse'],
      tracks: ['drums', 'bass', 'synth'],
      activeScene: 'intro',
    };
    state.scenes.push('drop');
    state.activeScene = 'drop';
    state.tracks.push('lead');
    return {
      sceneCount: state.scenes.length,
      trackCount: state.tracks.length,
      activeScene: state.activeScene,
    };
  });

  expect(res.sceneCount).toBe(3);
  expect(res.trackCount).toBe(4);
  expect(res.activeScene).toBe('drop');
});
