/**
 * Unified Web & Electron project lifecycle spec (uses shared studio-harness).
 * Verifies + New Project (or binding.newProject() when signed out), BOUND_CONNECTED state,
 * modal dismissal, and persistence across reload.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('project-lifecycle: create project binds and persists across reload @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true, dismissModal: false });

  const created = await page.evaluate(async () => {
    const newBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('New Project'),
    );
    if (newBtn) {
      newBtn.click();
      return { mode: 'clicked-button', ok: true };
    }
    const api = (window as unknown as {
      electronAPI: {
        binding: {
          newProject: (args: { name: string }) => Promise<{ success?: boolean }>;
          getState: () => Promise<{ state?: string }>;
        };
      };
    }).electronAPI;
    const res = await api.binding.newProject({ name: 'Web Fixture Project' });
    const st = await api.binding.getState();
    return { mode: 'binding-api-signed-out', ok: Boolean(res?.success && st?.state === 'BOUND_CONNECTED') };
  });

  expect(created.ok).toBe(true);
  await page.waitForTimeout(800);

  const modalClosed = await page.evaluate(
    () => !(document.body?.innerText || '').includes('Select a project to open or create a new one.'),
  );
  expect(modalClosed).toBe(true);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => {
      const txt = (document.body?.innerText || '').toUpperCase();
      return txt.includes('SCENES') && txt.includes('DRUMS');
    },
    { timeout: 30000 },
  );

  const persisted = await page.evaluate(() => {
    try {
      const raw = localStorage.getItem('studio:v2:guest:sas-browser-projects');
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) && arr.length > 0;
    } catch {
      return false;
    }
  });
  expect(persisted).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
