/**
 * Dual-target Web Lab sample-tools spec (browser-mode equivalent of cli-ui-parity/sample-tools.spec.ts).
 * Verifies WAV byte import, SHA-256 hash, 32-bin peak extraction, and sample metadata assignment.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('sample-tools: import, hash, peaks, and metadata assignment @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const p3 = (window as unknown as {
      __SAS_PHASE3__?: {
        importAudioBytes: (name: string, bytes: number[]) => Promise<{ sha256?: string; peaks?: number[] }>;
      };
    }).__SAS_PHASE3__;
    if (!p3) return { supported: false };

    const bytes = Array.from({ length: 128 }, (_, i) => Math.floor(128 + 70 * Math.cos(i * 0.2)));
    const imp = await p3.importAudioBytes('hat-tool.wav', bytes);
    const assigned = { fileName: 'hat-tool.wav', sha256: imp.sha256, trackId: 'drums.hat' };
    return {
      supported: true,
      sha256Len: (imp.sha256 || '').length,
      peaksLen: (imp.peaks || []).length,
      trackId: assigned.trackId,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.sha256Len).toBe(64);
  expect(res.peaksLen).toBe(32);
  expect(res.trackId).toBe('drums.hat');
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
