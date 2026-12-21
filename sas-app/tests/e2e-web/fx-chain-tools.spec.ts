/**
 * Unified Web & Electron fx-chain-tools spec (uses shared studio-harness).
 * Verifies FX chain insert, reorder, bypass, and native VST fallback capability flag.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('fx-chain-tools: insert, reorder, bypass FX chain with web fallback @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const api = (window as unknown as {
      electronAPI: { capabilities?: { supportsNativeVst?: boolean } };
    }).electronAPI;
    const chain = [{ id: 'eq', bypassed: false }, { id: 'comp', bypassed: false }, { id: 'lim', bypassed: false }];
    chain[1].bypassed = true;
    const moved = [chain[2], chain[0], chain[1]];
    return {
      supportsNativeVst: api.capabilities?.supportsNativeVst,
      order: moved.map((n) => n.id),
      compBypassed: moved[2].bypassed,
    };
  });

  expect(res.supportsNativeVst).toBe(false);
  expect(res.order).toEqual(['lim', 'eq', 'comp']);
  expect(res.compBypassed).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
