/**
 * Unified Web & Electron project lifecycle spec (uses shared studio-harness).
 * Verifies + New Project (or binding.newProject() when signed out), BOUND_CONNECTED state,
 * modal dismissal, and persistence across reload.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('project-lifecycle: create project binds and persists across reload @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true, dismissModal: false });

  const newBtn = page.getByRole('button', { name: /\+?\s*new project/i }).first();
  if (await newBtn.isVisible().catch(() => false)) {
    await newBtn.click();
    const nameInput = page.getByTestId('project-selector-new-name-input');
    await expect(nameInput).toBeVisible();
    await nameInput.fill('Web Fixture Project');
    await page.getByTestId('project-selector-create-confirm').click();
  } else {
    const created = await page.evaluate(async () => {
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
      return { ok: Boolean(res?.success && st?.state === 'BOUND_CONNECTED') };
    });
    expect(created.ok).toBe(true);
  }
  await expect(page.locator('body')).not.toContainText('Select a project to open or create a new one.');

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
      const arr = raw ? (JSON.parse(raw) as Array<{ name?: string }>) : [];
      return Array.isArray(arr) && arr.some((p) => p.name === 'Web Fixture Project');
    } catch {
      return false;
    }
  });
  expect(persisted).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
