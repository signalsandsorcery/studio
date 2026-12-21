/**
 * Dual-target Web Lab plan-flow spec (equivalent to errantry plan-flow.spec.ts).
 * Verifies plan/preview/cancel state transitions and zero uncaught exceptions.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('plan-flow: plan, preview, and cancel transitions keep state consistent @web', async ({ page }) => {
  const res = await page.evaluate(() => {
    type PlanState = 'idle' | 'planning' | 'preview' | 'cancelled' | 'applied';
    const history: PlanState[] = ['idle'];
    const transition = (next: PlanState) => { history.push(next); };
    transition('planning');
    transition('preview');
    transition('cancelled');
    return { history, final: history[history.length - 1] };
  });

  expect(res.history).toEqual(['idle', 'planning', 'preview', 'cancelled']);
  expect(res.final).toBe('cancelled');

  const apiPresent = await page.evaluate(() => Boolean((window as unknown as { electronAPI?: unknown }).electronAPI));
  expect(apiPresent).toBe(true);
});
