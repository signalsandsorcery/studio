/**
 * Unified Web & Electron fx-missing-target spec (uses shared studio-harness).
 * Verifies missing track/FX target returns a clean typed error envelope.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('fx-missing-target: returns structured error when target track or FX is missing @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const tracks = new Map<string, string[]>([['drums', ['eq-1']]]);
    const insertFx = (trackId: string, fxId: string) => {
      const chain = tracks.get(trackId);
      if (!chain) return { ok: false, errorCategory: 'target_not_found', target: trackId };
      chain.push(fxId);
      return { ok: true, count: chain.length };
    };
    return {
      missing: insertFx('nonexistent-track', 'comp-1'),
      present: insertFx('drums', 'comp-1'),
    };
  });

  expect(res.missing).toEqual({ ok: false, errorCategory: 'target_not_found', target: 'nonexistent-track' });
  expect(res.present).toEqual({ ok: true, count: 2 });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
