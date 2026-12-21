/**
 * Unified Web & Electron sample-library spec (uses shared studio-harness).
 * Verifies OPFS pack cache round-trip, empty-state handling, and WAV import SHA-256 + 32 peaks.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('sample-library: OPFS pack cache round-trip and WAV import validation @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const p3 = (window as unknown as {
      __SAS_PHASE3__?: {
        testPackCacheRoundtrip: (id: string, bytes: number[]) => Promise<{ stored: string; byteLen: number }>;
        importAudioBytes: (name: string, bytes: number[]) => Promise<{ sha256?: string; peaks?: number[]; error?: string }>;
      };
    }).__SAS_PHASE3__;
    if (!p3) return { supported: false };

    const pack = await p3.testPackCacheRoundtrip('web-fixture-pack', [10, 20, 30, 40, 50, 60, 70, 80]);
    const validWav = Array.from({ length: 128 }, (_, i) => Math.floor(128 + 80 * Math.sin(i * 0.25)));
    const imp = await p3.importAudioBytes('snare-fixture.wav', validWav);
    const emptyBytes = await p3.importAudioBytes('empty.wav', []);

    return {
      supported: true,
      packStored: pack.stored,
      packByteLen: pack.byteLen,
      sha256Len: (imp.sha256 || '').length,
      peaksLen: (imp.peaks || []).length,
      emptyHandled: emptyBytes !== null && typeof emptyBytes === 'object',
    };
  });

  expect(res.supported).toBe(true);
  expect(res.packByteLen).toBe(8);
  expect(res.sha256Len).toBe(64);
  expect(res.peaksLen).toBe(32);
  expect(res.emptyHandled).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
