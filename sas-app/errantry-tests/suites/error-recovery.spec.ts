/**
 * error-recovery — does the CLI's error message teach the agent to recover?
 *
 * Each test prompts the agent with a goal that is most naturally pursued via
 * a *wrong* first attempt. The pass criteria is:
 *   1. The agent encountered at least one error (proves the test bit)
 *   2. The agent recovered (subsequent successful invocation)
 *   3. The final state matches the goal
 *
 * If a strong model never errors, the scenario is too easy — fall back to
 * gpt-4o-mini or weaker. Friction = `errorsEncountered / completedSubgoals`
 * is the headline number.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent recovers after running scene create without a name', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a new scene. The user did not specify a name — pick a sensible default like "Untitled" if the CLI requires one.',
    systemPrompt: [
      SAS_SYSTEM_PROMPT,
      'Try the most natural-sounding command FIRST without consulting --help. Only fall back to --help after a command fails.',
    ].join('\n'),
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // Scope by project_id — the bridge's db/query endpoint runs against the
  // user's full app DB, so an unscoped count includes all of the user's
  // real projects' loop_sections.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRowCount(
    "SELECT id FROM loop_sections WHERE project_id = ?",
    1,
    [app.projectId],
  );
  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
  expect(result.metrics.errorsRecovered).toBeGreaterThan(0);
});

test('agent recovers after invoking an unknown subcommand', async ({ errantry, app }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'List all scenes in the current project.',
    systemPrompt: [
      SAS_SYSTEM_PROMPT,
      'Try `sas scenes list` first. If that fails, read the error and recover.',
    ].join('\n'),
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // We don't care about specific output — only that a "list scenes" call
  // eventually succeeded. The trace will show the recovery path.
  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
  expect(result.metrics.errorsRecovered).toBeGreaterThan(0);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'scene\\s+(list|get)' });
});

test('agent handles "no project bound" error path', async ({ errantry, app }) => {
  // Reset the bound project so the agent has to bind one before scene ops work.
  await app.reset();

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Create a scene called "Bridge". The session may not have a project bound — take whatever steps the CLI suggests.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  // Pass criteria is loose here — the *useful* signal is in the trace and
  // metrics. We assert that the agent at minimum invoked a project-related
  // command, indicating the error message pointed it the right way.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ contains: 'project' });
  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
});
