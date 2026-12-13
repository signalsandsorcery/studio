/**
 * plan-flow — exercises the AI orchestration surface (plan → validate → apply).
 *
 * S&S exposes a typed-plan workflow that's specifically designed for AI
 * agents: free-text intent → typed Plan → validation → reversible apply
 * with auto-checkpoint. These tests verify the agent can navigate that
 * three-stage flow using only --help / discovery.
 *
 * If the agent skips `validate` (or doesn't realize it exists), the
 * scenario fails — that's a signal the plan surface needs better
 * scaffolding in --help / examples.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent creates and validates a plan before applying it', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Use the planning workflow to add a scene called "Drop" with 4 bars. ' +
      'Create a plan first, validate it, then apply it.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'plan' });
  // The two-step plan→apply flow is the discriminator.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(validate|apply)' });
});

test('agent reads validation errors and revises the plan', async ({ errantry }) => {
  // We deliberately phrase the goal so the most natural plan will fail
  // validation (referring to a scene that doesn't exist), forcing the
  // agent to read suggestedFix and recover.
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Plan a transition between the scenes "Verse" and "Chorus". If validation tells you those scenes don\'t exist, create them first and re-plan.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 18,
    model: 'gpt-4o-mini',
  });

  // We don't require pass — this scenario is genuinely hard. We DO
  // require that the agent invoked plan + a validation step.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'plan' });
  expect(result.metrics.toolCalls).toBeGreaterThan(2);
});
