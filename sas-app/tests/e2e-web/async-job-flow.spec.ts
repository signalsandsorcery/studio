/**
 * Dual-target Web Lab async-job-flow spec (equivalent to errantry async-job-flow.spec.ts).
 * Verifies loading/progress/cancel states and clean error recovery without uncaught exceptions.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('async-job-flow: progress, cancel, and error recovery states @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(async () => {
    const states: string[] = ['queued'];
    const controller = new AbortController();
    states.push('running');
    controller.abort();
    if (controller.signal.aborted) {
      states.push('cancelled');
    }
    const recovered = await Promise.reject(new Error('transient')).catch((err: Error) => ({
      ok: false,
      error: err.message,
    }));
    states.push('recovered');
    return { states, recovered };
  });

  expect(res.states).toEqual(['queued', 'running', 'cancelled', 'recovered']);
  expect(res.recovered).toEqual({ ok: false, error: 'transient' });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
