/**
 * Unified Web & Electron fx-error-recovery spec (uses shared studio-harness).
 * Verifies missing/invalid FX parameter handling returns clean errors without uncaught exceptions.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('fx-error-recovery: missing/invalid FX target handled gracefully @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        capabilities?: { supportsNativeVst?: boolean };
        pluginHost?: { invoke?: (...args: unknown[]) => Promise<unknown> };
      };
    }).electronAPI;

    const inv = typeof api.pluginHost?.invoke === 'function'
      ? await api.pluginHost.invoke('missing.fx.plugin', 'setParam', { paramId: 'bad', value: 99 }, 'scene-1')
      : null;
    return {
      supportsNativeVst: api.capabilities?.supportsNativeVst,
      invokeReturnedGracefully: inv !== undefined,
    };
  });

  expect(res.supportsNativeVst).toBe(false);
  expect(res.invokeReturnedGracefully).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
