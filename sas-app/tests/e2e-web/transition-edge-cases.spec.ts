/**
 * Dual-target Web Lab transition-edge-cases spec.
 * Verifies real Web Lab transition capability flags and button gating (and does
 * NOT assert the stale SELF_TRANSITION ban — core-transitions.ts allows self-transitions).
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';
import { onlyOnDesktop } from './helpers/web-surface';

test('transition-edge-cases: Web Lab gates + Transition cleanly and exposes honest title @web', async ({ page }) => {
  onlyOnDesktop('The button that makes a transition scene', 'by-hand.spec.ts and transitions.spec.ts');
  const errors = await launchStudio(page, { e2eTestMode: true });

  const createBtn = page.getByTestId('create-transition-btn');
  await expect(createBtn).toBeVisible({ timeout: 15000 });

  const state = await createBtn.evaluate((el) => ({
    disabled: (el as HTMLButtonElement).disabled,
    unsupported: el.getAttribute('data-unsupported'),
    title: el.getAttribute('title') || '',
  }));

  expect(state.title.length).toBeGreaterThan(0);
  if (state.unsupported === 'true') {
    expect(state.disabled).toBe(true);
  }

  // Ensure clicking/inspecting the control never throws or opens an error boundary.
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
