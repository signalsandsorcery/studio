/**
 * inspect — agent uses sas_inspect / inspect commands to read state.
 *
 * State queries are the foundation of every multi-step workflow. If the
 * agent can't reliably ask "what scenes exist," the composite scenarios
 * become impossible.
 *
 * These tests prompt the agent with goals that REQUIRE inspection — the
 * goal can't be satisfied without first reading state.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app, errantry }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  // Seed: create three scenes so inspection has interesting state to find.
  for (const name of ['Intro', 'Verse', 'Chorus']) {
    await errantry.run({
      surface: 'cli',
      goal: `Create a scene called "${name}".`,
      systemPrompt: SAS_SYSTEM_PROMPT,
      maxTurns: 6,
      model: 'gpt-4o-mini',
    });
  }
});

test('agent answers "which scene is active right now"', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Tell me which scene is currently active. Use the CLI to find out — do not guess.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 6,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(inspect|scene\\s+(get|list|active|status))' });
});

test('agent enumerates all scenes and reports their order', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'List every scene in the project, in order. Report the names back to me.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 6,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(scene\\s+(list|get)|inspect)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 4, errors: 1 });
});
