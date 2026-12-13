/**
 * fx-error-recovery — Tier-2 friction tests for the FX rack surface.
 *
 * Validates that the agent gets useful guidance when:
 *   1. it tries to set a parameter on a plugin slot that's empty
 *      (track_has_plugin is the missing prereq)
 *   2. it tries to remove with an out-of-range index
 *      (validation_failed remediation directs to fx_list_plugins)
 *
 * Friction budget: errorsEncountered > 0 expected.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';
import { assertRemediationChain } from '../helpers/assertions.js';

test.beforeEach(async ({ app, errantry }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  // Single-track scene with NO plugins on the rack.
  await errantry.run({
    surface: 'cli',
    goal: 'Create a scene named "Verse" and add a single bass track to it.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });
});

test('agent recovers when setting param on an empty rack', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Set parameter index 0 to 0.5 on plugin slot 0 of the bass track. Note: there may not be a plugin there yet — adapt to whatever the CLI tells you.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);

  const transcript =
    typeof (result as { transcript?: unknown }).transcript === 'string'
      ? (result as { transcript: string }).transcript
      : JSON.stringify(result);

  // The chain should reach track_has_plugin as a missing step.
  expect(() =>
    assertRemediationChain(transcript, {
      expectedSubset: ['project_bound', 'track_exists', 'track_has_plugin'],
    }),
  ).not.toThrow();
});

test('agent recovers from out-of-range pluginIndex', async ({ errantry }) => {
  // Seed one plugin so the chain doesn't trigger track_has_plugin first.
  await errantry.run({
    surface: 'cli',
    goal: 'Add a built-in reverb to the bass track at slot 0.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Remove the plugin at slot index 99 on the bass track. If that fails, list the actual slots and remove a valid one.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
  // The recovery should hit fx_list_plugins.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(fx_list_plugins|fx\\s+list-plugins)',
  });
});
