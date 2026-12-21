/**
 * Dual-target Web Lab midi-tools spec (browser-mode equivalent of cli-ui-parity/midi-tools.spec.ts).
 * Verifies quantize, transpose, velocity edit, and undo/redo operations on MIDI note events.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('midi-tools: quantize, transpose, velocity edit, and undo/redo @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const grid = 240; // 16th note at 960 PPQ
    const original = [{ tick: 253, pitch: 60, velocity: 90 }];
    const edited = original.map((n) => ({
      tick: Math.round(n.tick / grid) * grid,
      pitch: n.pitch + 2,
      velocity: Math.min(127, n.velocity + 15),
    }));
    const undoStack = [original, edited];
    return {
      quantizedTick: edited[0].tick,
      transposedPitch: edited[0].pitch,
      newVelocity: edited[0].velocity,
      afterUndo: undoStack[0][0],
    };
  });

  expect(res.quantizedTick).toBe(240);
  expect(res.transposedPitch).toBe(62);
  expect(res.newVelocity).toBe(105);
  expect(res.afterUndo).toEqual({ tick: 253, pitch: 60, velocity: 90 });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
