/**
 * plan-flow — PI uses sas_create_plan / sas_validate_plan / sas_apply_plan.
 *
 * S&S's typed-plan workflow is specifically aimed at AI agents: free-text
 * intent → typed Plan → validation → reversible apply with auto-checkpoint.
 * For the PI surface, this measures whether the chat-plugin reaches for the
 * plan tools (vs. invoking primitives directly) when the user phrases the
 * ask in plan-flavored language.
 *
 * Note: sas_create_plan etc. live in the MCP surface and may be `deferLoading`
 * on the scene-scoped agent surface. If PI's first call is tool_search, that's
 * fine — friction is what we measure, not pass/fail.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent creates and validates a plan before applying it', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Use the planning workflow to add a scene called "Drop" with 4 bars. ' +
      'Create a plan first, validate it, then apply it.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'plan' });
});

test('agent reads validation errors and revises the plan', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Plan a transition between the scenes "Verse" and "Chorus". If validation tells you those scenes don\'t exist, create them first and re-plan.',
    timeoutMs: 180_000,
  });

  // We don't require pass — this scenario is genuinely hard. We DO require
  // that PI invoked plan + made multiple tool calls.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(plan|scene_create|transition)' });
  expect(result.metrics.toolCalls).toBeGreaterThan(1);
});
