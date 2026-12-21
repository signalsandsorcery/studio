/**
 * Dual-target Web Lab query-smoke spec (browser-mode equivalent of cli-ui-parity/query-smoke.spec.ts).
 * Verifies read-only project/scene/track query inspection via web-fixture.ts.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('query-smoke: read-only project, binding, and capability queries @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        binding: { getState: () => Promise<{ success?: boolean; state?: string }> };
        capabilities?: { isWeb?: boolean; supportsWebAudio?: boolean };
        pluginManager: { list: () => Promise<unknown> };
      };
    }).electronAPI;
    const binding = await api.binding.getState();
    const plugins = await api.pluginManager.list();
    return {
      bindingOk: Boolean(binding?.success),
      isWeb: Boolean(api.capabilities?.isWeb),
      supportsWebAudio: Boolean(api.capabilities?.supportsWebAudio),
      pluginsReturned: plugins !== undefined,
    };
  });

  expect(res.bindingOk).toBe(true);
  expect(res.isWeb).toBe(true);
  expect(res.supportsWebAudio).toBe(true);
  expect(res.pluginsReturned).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
