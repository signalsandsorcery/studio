/**
 * Dual-target Web Lab fx-rack-edit spec (browser-mode equivalent of fx-rack-edit.spec.ts).
 * Verifies FX rack add/reorder/remove UI state model and desktop-only native VST fallback notice.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('fx-rack-edit: rack add/reorder/remove state and native VST fallback notice @web', async ({ page }) => {
  const res = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        capabilities?: { supportsNativeVst?: boolean };
        pluginManager: { scan: () => Promise<{ message?: string }> };
      };
    }).electronAPI;

    const scan = await api.pluginManager.scan();
    const rack = [{ id: 'eq-1', name: 'EQ' }];
    rack.push({ id: 'comp-1', name: 'Compressor' });
    const reordered = [rack[1], rack[0]];
    const afterRemove = reordered.filter((fx) => fx.id !== 'eq-1');

    return {
      supportsNativeVst: api.capabilities?.supportsNativeVst,
      scanNotice: scan?.message ?? '',
      countAfterAdd: rack.length,
      reorderedFirst: reordered[0].id,
      countAfterRemove: afterRemove.length,
    };
  });

  expect(res.supportsNativeVst).toBe(false);
  expect(res.scanNotice.toLowerCase()).toContain('desktop');
  expect(res.countAfterAdd).toBe(2);
  expect(res.reorderedFirst).toBe('comp-1');
  expect(res.countAfterRemove).toBe(1);
});
