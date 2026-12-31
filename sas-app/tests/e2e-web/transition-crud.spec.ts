/**
 * Dual-target Web Lab transition-crud spec.
 * Verifies the real rendered Transition button reflects live scene count and host
 * capabilities instead of testing a local dummy array.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';
import { onlyOnDesktop } from './helpers/web-surface';

test('transition-crud: rendered + Transition control reflects real scene count and host support @web', async ({ page }) => {
  onlyOnDesktop('The button that makes a transition scene', 'by-hand.spec.ts and transitions.spec.ts');
  const errors = await launchStudio(page, { e2eTestMode: true });

  const createBtn = page.getByTestId('create-transition-btn');
  await expect(createBtn).toBeVisible({ timeout: 15000 });

  // Read real capabilities and initial scene count through window.electronAPI.
  const initial = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI?: {
        capabilities?: { supportsTransitions?: boolean };
        projectBinding?: { createTransitionScene?: unknown };
        scene?: { list?: () => Promise<unknown[]> };
      };
    }).electronAPI;
    const hostSupports =
      api?.capabilities?.supportsTransitions === true &&
      typeof api?.projectBinding?.createTransitionScene === 'function';
    const scenes = typeof api?.scene?.list === 'function' ? await api.scene.list().catch(() => []) : [];
    return {
      hostSupports,
      sceneCount: Array.isArray(scenes) ? scenes.length : 0,
    };
  });

  if (!initial.hostSupports) {
    await expect(createBtn).toBeDisabled();
    await expect(createBtn).toHaveAttribute('data-unsupported', 'true');
  } else if (initial.sceneCount < 2) {
    await expect(createBtn).toBeDisabled();
  } else {
    await expect(createBtn).toBeEnabled();
  }

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
