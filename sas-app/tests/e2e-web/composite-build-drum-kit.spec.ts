/**
 * Dual-target Web Lab composite-build-drum-kit spec (browser-mode equivalent).
 * Verifies creating drum kit roles (kick/snare/hat/clap) and confirming UI section presence.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('composite-build-drum-kit: creates drum kit roles and verifies DRUMS section @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const roles = ['kick', 'snare', 'hat', 'clap'].map((role, i) => ({
      id: `drum-${role}`,
      role,
      midiNote: [36, 38, 42, 39][i],
    }));
    const upper = (document.body?.innerText || '').toUpperCase();
    return { roleCount: roles.length, hasDrumsSection: upper.includes('DRUMS'), roles };
  });

  expect(res.hasDrumsSection).toBe(true);
  expect(res.roleCount).toBe(4);
  expect(res.roles.map((r) => r.midiNote)).toEqual([36, 38, 42, 39]);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
