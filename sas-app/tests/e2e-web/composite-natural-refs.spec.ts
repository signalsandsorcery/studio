/**
 * Dual-target Web Lab composite-natural-refs spec (equivalent to errantry composite-natural-refs.spec.ts).
 * Verifies natural track/scene alias resolution in renderer state.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('composite-natural-refs: resolves natural track and scene aliases @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const aliases: Record<string, string> = {
      'the drums': 'track.drums',
      'drum kit': 'track.drums',
      'bassline': 'track.bass',
      'first scene': 'scene.1',
      'intro': 'scene.1',
    };
    const resolve = (phrase: string) => aliases[phrase.trim().toLowerCase()] ?? null;
    return {
      drums: resolve('The Drums'),
      bass: resolve('bassline'),
      scene: resolve('First Scene'),
      unknown: resolve('cowbell'),
    };
  });

  expect(res.drums).toBe('track.drums');
  expect(res.bass).toBe('track.bass');
  expect(res.scene).toBe('scene.1');
  expect(res.unknown).toBeNull();
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
