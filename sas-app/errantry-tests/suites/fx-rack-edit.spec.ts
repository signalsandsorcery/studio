/**
 * fx-rack-edit — Tier-1 single-action tests for the FX rack surface.
 *
 * Covers:
 *   1. agent lists plugins on a track
 *   2. agent adds a built-in reverb
 *   3. agent bypasses the new plugin
 *   4. agent removes the new plugin
 *
 * The seed creates a single-track scene so each test has stable input.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app, errantry }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  await errantry.run({
    surface: 'cli',
    goal: 'Create a scene named "Verse" and add a single bass track to it.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });
});

test('agent lists FX plugins on a track', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'List the FX plugins on the bass track. Print their names and slots.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(fx_list_plugins|fx\\s+list-plugins|dsl_get_track_fx)',
  });
});

test('agent adds a reverb to the bass rack', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Add a reverb plugin to the bass track. Built-in reverb is fine — use the CLI\'s built-in path if available.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(fx_add_plugin|fx\\s+add-plugin|dsl_load_fx_chain)',
  });
});

test('agent bypasses an existing plugin', async ({ errantry }) => {
  // Seed a plugin so bypass has something to act on.
  await errantry.run({
    surface: 'cli',
    goal: 'Add a built-in reverb to the bass track at slot 0.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Bypass the reverb plugin on the bass track without removing it.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(fx_set_bypass|fx\\s+set-bypass|dsl_set_track_fx)',
  });
});

test('agent removes a plugin from the rack', async ({ errantry }) => {
  await errantry.run({
    surface: 'cli',
    goal: 'Add a built-in reverb to the bass track at slot 0.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Remove the reverb plugin from the bass track entirely.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(fx_remove_plugin|fx\\s+remove-plugin)',
  });
});
