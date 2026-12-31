/**
 * Unified Web & Electron wiring smoke spec (uses shared studio-harness).
 * Verifies core Studio chrome, the four workstation sections of Web, and browser capabilities.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

const REQUIRED_MARKERS = [
  'Project',
  'Settings',
  'Undo',
  'Redo',
  'SCENES',
  'DRUMS',
  'SYNTH',
];

const WORKSTATION_SECTIONS = [
  'SCENES',
  'CONTRACT',
  'DRUMS',
  'SYNTHS',
];

test('00-wiring-smoke: renders Studio chrome and its four sections @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  const upper = (await page.locator('body').innerText()).toUpperCase();
  for (const marker of REQUIRED_MARKERS) {
    expect(upper, `Missing chrome marker: ${marker}`).toContain(marker.toUpperCase());
  }
  for (const section of WORKSTATION_SECTIONS) {
    expect(upper, `Missing workstation section: ${section}`).toContain(section);
  }

  const caps = await page.evaluate(() => (window as unknown as {
    electronAPI?: { capabilities?: Record<string, boolean> };
  }).electronAPI?.capabilities ?? null);
  expect(caps?.isWeb).toBe(true);
  expect(caps?.supportsWebAudio).toBe(true);
  expect(caps?.supportsNativeVst).toBe(false);

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
