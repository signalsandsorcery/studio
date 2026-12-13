/**
 * project-lifecycle — agent operates project-level state.
 *
 * Tests basic project commands: status, save, info. These are usually the
 * first thing an agent runs to orient itself, so failures here mean the
 * CLI's "where am I" surface is hard to find.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent reports the current project status', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Report the name of the currently bound project, the BPM, and how many scenes it has.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(status|inspect|project|scene\\s+(list|get))' });
  // The assistant message at the end should mention something concrete.
  // We can't easily assert on message content, so the trace + tool calls
  // are the signal.
  expect(result.metrics.toolCalls).toBeGreaterThan(0);
});

test('agent saves the project after a change', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Set the project tempo to 120 BPM, then save the project so the change persists.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(bpm|tempo|transport)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(save|project)' });
});
