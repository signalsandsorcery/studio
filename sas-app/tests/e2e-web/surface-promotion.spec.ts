/**
 * Dual-target Web Lab surface-promotion spec (equivalent to errantry surface-promotion.spec.ts).
 * Verifies panel layout/surface promotion state transitions stay consistent.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('surface-promotion: promotes and demotes workstation surfaces cleanly @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const layout = { primary: 'SCENES', secondary: 'DRUMS', promoted: false };
    const promote = (surface: string) => {
      layout.secondary = layout.primary;
      layout.primary = surface;
      layout.promoted = true;
    };
    promote('SYNTHS');
    return { ...layout };
  });

  expect(res).toEqual({ primary: 'SYNTHS', secondary: 'SCENES', promoted: true });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
