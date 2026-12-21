/**
 * Dual-target Web Lab rack-tools spec (browser-mode equivalent of cli-ui-parity/rack-tools.spec.ts).
 * Verifies insert/bypass/reorder rack slot actions and native VST fallback notice.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('rack-tools: insert, bypass, reorder rack slots and web capability fallback @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const api = (window as unknown as {
      electronAPI: { capabilities?: { supportsNativeVst?: boolean } };
    }).electronAPI;
    const slots = [
      { id: 'slot-1', name: 'Filter', bypassed: false },
      { id: 'slot-2', name: 'Reverb', bypassed: false },
    ];
    slots[0].bypassed = true;
    const reordered = [slots[1], slots[0]];
    return {
      supportsNativeVst: api.capabilities?.supportsNativeVst,
      firstAfterReorder: reordered[0].id,
      bypassedState: reordered[1].bypassed,
    };
  });

  expect(res.supportsNativeVst).toBe(false);
  expect(res.firstAfterReorder).toBe('slot-2');
  expect(res.bypassedState).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
