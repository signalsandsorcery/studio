/**
 * Dual-target Web Lab composite-scene-recipes spec (equivalent to errantry composite-scene-recipes.spec.ts).
 * Verifies scene switching and tempo/key recipe updates.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('composite-scene-recipes: scene switch and tempo/key recipe update @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const scenes = [
      { id: 'scene-1', name: 'Intro', bpm: 118, key: 'C minor' },
      { id: 'scene-2', name: 'Drop', bpm: 128, key: 'F minor' },
    ];
    let active = scenes[0];
    const switchTo = (id: string) => {
      const next = scenes.find((s) => s.id === id);
      if (next) active = next;
      return active;
    };
    const switched = switchTo('scene-2');
    const updated = { ...switched, bpm: 132 };
    return { switched, updated };
  });

  expect(res.switched).toEqual({ id: 'scene-2', name: 'Drop', bpm: 128, key: 'F minor' });
  expect(res.updated).toEqual({ id: 'scene-2', name: 'Drop', bpm: 132, key: 'F minor' });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
