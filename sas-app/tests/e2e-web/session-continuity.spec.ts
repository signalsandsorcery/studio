/**
 * Dual-target Web Lab session-continuity spec (equivalent to errantry session-continuity.spec.ts).
 * Verifies active project and session state persist cleanly across full page reload.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('session-continuity: active project and state persist across reload @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const created = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        binding: {
          newProject: (args: { name: string }) => Promise<{ success?: boolean }>;
          getState: () => Promise<{ state?: string }>;
        };
      };
    }).electronAPI;
    const res = await api.binding.newProject({ name: 'Continuity Session Project' });
    const st = await api.binding.getState();
    localStorage.setItem('sas-web-session-continuity-marker', 'alive-v1');
    return { ok: Boolean(res?.success), state: st?.state ?? null };
  });

  expect(created.ok).toBe(true);
  expect(created.state).toBe('BOUND_CONNECTED');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => (document.body?.innerText || '').toUpperCase().includes('SCENES'),
    { timeout: 30000 },
  );

  const afterReload = await page.evaluate(() => ({
    marker: localStorage.getItem('sas-web-session-continuity-marker'),
    hasProjects: (() => {
      try {
        const arr = JSON.parse(localStorage.getItem('studio:v2:guest:sas-browser-projects') || '[]');
        return Array.isArray(arr) && arr.length > 0;
      } catch {
        return false;
      }
    })(),
  }));

  expect(afterReload.marker).toBe('alive-v1');
  expect(afterReload.hasProjects).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
