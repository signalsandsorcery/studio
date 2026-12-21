/**
 * Dual-target Web Lab plugin-discovery spec (browser-mode equivalent of plugin-discovery.spec.ts).
 * Verifies pluginManager.list returns an array and desktop-only VST scan shows a friendly web notice.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('plugin-discovery: desktop-only VST scan & Surge check return friendly web notices @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        capabilities?: { supportsNativeVst?: boolean; supportsNativeSurge?: boolean };
        pluginManager: {
          list: () => Promise<unknown>;
          scan: () => Promise<{ message?: string; plugins?: unknown[] }>;
        };
        surge: {
          checkInstall: () => Promise<{ installed?: boolean; message?: string }>;
        };
      };
    }).electronAPI;

    const list = await api.pluginManager.list();
    const scan = await api.pluginManager.scan();
    const surge = await api.surge.checkInstall();
    const bodyUpper = (document.body?.innerText || '').toUpperCase();
    const sections = ['SCENES', 'CONTRACT', 'DRUMS', 'INSTRUMENTS', 'SYNTHS', 'BASS', 'ENSEMBLE', 'ARPEGGIATOR', 'PADS', 'LOOPS'];
    const sectionsPresent = sections.filter((s) => bodyUpper.includes(s)).length;

    return {
      supportsNativeVst: api.capabilities?.supportsNativeVst,
      supportsNativeSurge: api.capabilities?.supportsNativeSurge,
      listIsArray: Array.isArray(list) || Array.isArray((list as { plugins?: unknown[] })?.plugins),
      scanMessage: scan?.message ?? '',
      surgeMessage: surge?.message ?? '',
      sectionsPresent,
    };
  });

  expect(res.supportsNativeVst).toBe(false);
  expect(res.supportsNativeSurge).toBe(false);
  expect(res.listIsArray).toBe(true);
  expect(res.scanMessage.toLowerCase()).toContain('desktop');
  expect(res.surgeMessage.toLowerCase()).toContain('desktop');
  expect(res.sectionsPresent).toBe(10);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
