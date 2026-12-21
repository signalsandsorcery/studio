/**
 * Dual-target Web Lab rendering/export spec (browser-mode equivalent of rendering.spec.ts).
 * Verifies .sasplay and .sasseed ZIP magic header (504b0304), ppq=960, and <50KB seed budget.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('rendering: .sasplay and .sasseed export magic 504b0304, ppq=960, <50KB @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const p3 = (window as unknown as {
      __SAS_PHASE3__?: {
        buildSasplayZip: (name: string) => { fileName: string; byteLen: number; magicHex: string; hasBlobUrl: boolean };
        buildSasseed: (name: string) => {
          fileName: string;
          byteLen: number;
          magicHex: string;
          ppq: number;
          verify: { ok: boolean; code: string | null };
        };
      };
    }).__SAS_PHASE3__;
    if (!p3) return { supported: false };

    const sasplay = p3.buildSasplayZip('Fixture Render Project');
    const sasseed = p3.buildSasseed('Fixture Render Seed');
    return { supported: true, sasplay, sasseed };
  });

  expect(res.supported).toBe(true);
  expect(res.sasplay?.magicHex).toBe('504b0304');
  expect(res.sasplay?.byteLen).toBeGreaterThan(0);
  expect(res.sasplay?.hasBlobUrl).toBe(true);

  expect(res.sasseed?.magicHex).toBe('504b0304');
  expect(res.sasseed?.ppq).toBe(960);
  expect(res.sasseed?.byteLen).toBeGreaterThan(0);
  expect(res.sasseed?.byteLen).toBeLessThanOrEqual(51200);
  expect(res.sasseed?.verify?.ok).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
