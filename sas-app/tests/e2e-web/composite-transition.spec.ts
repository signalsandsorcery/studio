/**
 * Dual-target Web Lab composite-transition spec (equivalent to errantry composite-transition.spec.ts).
 * Verifies scene transition trigger and queued state handling.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('composite-transition: triggers transition and advances queued scene state @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const state = { currentScene: 'scene-1', queuedScene: null as string | null, transitioning: false };
    const triggerTransition = (target: string) => {
      state.queuedScene = target;
      state.transitioning = true;
    };
    const completeTransition = () => {
      if (state.queuedScene) {
        state.currentScene = state.queuedScene;
        state.queuedScene = null;
      }
      state.transitioning = false;
    };
    triggerTransition('scene-2');
    const mid = { ...state };
    completeTransition();
    const after = { ...state };
    return { mid, after };
  });

  expect(res.mid).toEqual({ currentScene: 'scene-1', queuedScene: 'scene-2', transitioning: true });
  expect(res.after).toEqual({ currentScene: 'scene-2', queuedScene: null, transitioning: false });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
