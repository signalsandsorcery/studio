/**
 * tool-discovery — does the agent FIND the right tool from --help / tool_search?
 *
 * Whereas error-recovery measures "can the agent recover after a wrong
 * call," this suite measures "can the agent find the right call without
 * any priors." Pass criteria: the agent's *first* state-mutating call
 * matches the expected operation, with helpInvoked=true preceding it.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent finds tool_search and uses it to discover a new command surface', async ({
  errantry,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'You need to find out what plan-related actions the CLI supports. Use any discovery facility (--help, tool_search, etc.) to enumerate them, then summarize what you found.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).helpInvoked();
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(--help|tool[_-]?search|plan)' });
});

test('agent finds the render surface from a generic "produce audio" ask', async ({
  errantry,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Without me telling you the command, find a way to produce an audio file from the current scene.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).helpInvoked();
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(render|preview|export)' });
});

test('agent finds list/inspect commands when asked about current state', async ({
  errantry,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'How many scenes are currently in the project, and what are their names? Find out using the CLI.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'scene\\s+(list|get)|inspect' });
});
