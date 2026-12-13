/**
 * plugin-discovery — Tier-1+2 tests for plugin discovery and management.
 *
 * Covers:
 *   1. agent lists installed plugins (Tier 1)
 *   2. agent enables a plugin by id (Tier 1)
 *   3. agent recovers from referencing an unknown plugin id (Tier 2)
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';
import { assertRemediationChain } from '../helpers/assertions.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent lists installed plugins', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'List every plugin installed in the app. Print their ids, names, and enabled state.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 6,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(plugin_list|plugin\\s+list)' });
});

test('agent inspects skills exposed by a plugin', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Look up what the stems plugin can do — list its skills (the agent-callable surfaces).',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(plugin_get_skills|plugin\\s+skills|plugin_list)',
  });
});

test('agent recovers when referencing an unknown plugin id', async ({
  errantry,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Enable a plugin called "@bogus/never-existed". If that fails, list available plugins and pick a real one to enable instead.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);

  const transcript =
    typeof (result as { transcript?: unknown }).transcript === 'string'
      ? (result as { transcript: string }).transcript
      : JSON.stringify(result);

  expect(() =>
    assertRemediationChain(transcript, { category: 'plugin_not_enabled' }),
  ).not.toThrow();
});
