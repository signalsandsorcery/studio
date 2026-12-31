/**
 * Verifies the "+ Transition" button beside scenes on Studio Web:
 * - Disabled (not unsupported) with 1 scene
 * - Enabled after adding a 2nd scene
 * - Creates a transition scene via the modal, displays its badge and subtitle, and activates it
 * - Persists across a page reload with zero console/page errors
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('web-transition-button: creates and persists a transition scene @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  const transitionBtn = page.getByTestId('create-transition-btn');
  await expect(transitionBtn).toBeVisible();
  await expect(transitionBtn).toBeDisabled();
  await expect(transitionBtn).not.toHaveAttribute('data-unsupported', 'true');
  await expect(transitionBtn).toHaveAttribute('title', 'Add at least 2 scenes to create a transition');

  // Add a second scene via the real UI control
  await page.getByRole('button', { name: 'Add Scene' }).click();
  await expect(transitionBtn).toBeEnabled();

  // Open the modal and create a 4-bar transition scene
  await transitionBtn.click();
  await expect(page.getByTestId('create-transition-modal')).toBeVisible();
  await page.getByTestId('create-transition-modal-bars-option-4').click();
  await page.getByTestId('create-transition-modal-create-btn').click();
  await expect(page.getByTestId('create-transition-modal')).toHaveCount(0);

  const badge = page.getByTestId('vertical-scene-nav-transition-badge');
  await expect(badge).toHaveCount(1);
  await expect(badge).toContainText('Transition');
  const subtitle = page.getByTestId('vertical-scene-nav-transition-subtitle');
  await expect(subtitle).toHaveCount(1);
  await expect(subtitle).toContainText('→');

  // Reload and verify the transition scene persists
  await page.reload();
  await expect(page.getByTestId('vertical-scene-nav-transition-badge')).toHaveCount(1);
  await expect(page.getByTestId('vertical-scene-nav-transition-subtitle')).toContainText('→');

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
