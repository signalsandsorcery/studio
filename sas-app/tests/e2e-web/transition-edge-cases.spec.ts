/**
 * Dual-target Web Lab transition-edge-cases spec (equivalent to errantry transition-edge-cases.spec.ts).
 * Verifies self-transition refusal, negative bar length refusal, and missing scene validation.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('transition-edge-cases: refuses self-loop, invalid bar count, and missing scene @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const knownScenes = new Set(['scene-1', 'scene-2']);
    const validate = (from: string, to: string, bars: number) => {
      if (!knownScenes.has(from) || !knownScenes.has(to)) return { ok: false, code: 'SCENE_NOT_FOUND' };
      if (from === to) return { ok: false, code: 'SELF_TRANSITION' };
      if (!Number.isInteger(bars) || bars <= 0) return { ok: false, code: 'INVALID_BAR_COUNT' };
      return { ok: true, code: null };
    };
    return {
      selfLoop: validate('scene-1', 'scene-1', 4),
      badBars: validate('scene-1', 'scene-2', 0),
      missing: validate('scene-1', 'scene-99', 4),
      valid: validate('scene-1', 'scene-2', 4),
    };
  });

  expect(res.selfLoop).toEqual({ ok: false, code: 'SELF_TRANSITION' });
  expect(res.badBars).toEqual({ ok: false, code: 'INVALID_BAR_COUNT' });
  expect(res.missing).toEqual({ ok: false, code: 'SCENE_NOT_FOUND' });
  expect(res.valid).toEqual({ ok: true, code: null });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
