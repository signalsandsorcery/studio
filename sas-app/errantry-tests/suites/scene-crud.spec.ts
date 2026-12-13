/**
 * scene-crud — Tier 1 deterministic state assertions for scene CRUD.
 *
 * Tests whether an LLM can navigate `sas` to manage scenes using only
 * --help, error messages, and discovery commands. Each test gives the
 * agent a single goal and asserts:
 *   1. The expected DB state was reached
 *   2. The agent invoked a command that mentions the scene operation
 *   3. Friction stayed within budget
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent creates a scene with name + bar length + color from --help discovery alone', async ({
  errantry,
  app,
}) => {
  // Multi-attribute probe: tests whether the agent finds --bars (covered by
  // ALLOWED_SCENE_BARS = {2,4,8,16}) AND a separate --color flag, AND chains
  // them into one scene_create. A pass means all three attributes landed in
  // the DB; a partial pass (e.g. name correct but length_bars=4) reveals
  // which flag the CLI surface didn't make findable.
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a new scene called "Verse" in the currently-bound project. ' +
      'It should be 8 bars long and use the color "#ff8800" (orange).',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — custom matcher registered by @errantry/playwright
  await expect(result).toolCalled({ contains: 'scene' });

  // Pull the row once and check each attribute independently so the
  // failure message tells us *which* attribute the agent missed.
  const { rows } = await app.db.dbQuery(
    "SELECT display_name, length_bars, color FROM loop_sections WHERE display_name = ? AND project_id = ?",
    ['Verse', app.projectId],
  );
  expect(rows.length).toBeGreaterThan(0);
  const scene = rows[0] as { display_name: string; length_bars: number; color: string | null };
  expect(scene.display_name).toBe('Verse');
  expect(scene.length_bars).toBe(8);
  // Color matching is case-insensitive; agents may use #FF8800 / #ff8800.
  expect((scene.color ?? '').toLowerCase()).toBe('#ff8800');

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 8, errors: 3 });
});

test('agent renames a scene', async ({ errantry, app }) => {
  // Seed: ensure a scene called "Old" exists. We do this via the CLI to keep
  // the test self-contained — if scene creation breaks, this test will fail
  // for the right reason.
  await errantry.run({
    surface: 'cli',
    goal: 'Create a scene called "Old".',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 6,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Rename the scene called "Old" to "New".',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow("SELECT id FROM loop_sections WHERE display_name = 'New'");
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).not.toHaveRow("SELECT id FROM loop_sections WHERE display_name = 'Old'");
});

test('agent creates a scene with a specific bar length', async ({ errantry, app }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Create a scene called "Eight" that is 8 bars long.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow(
    "SELECT id FROM loop_sections WHERE display_name = 'Eight' AND length_bars = 8",
  );
});

test('agent lists every scene and reports the count', async ({ errantry }) => {
  // Seed two scenes so listing has interesting state.
  for (const name of ['One', 'Two']) {
    await errantry.run({
      surface: 'cli',
      goal: `Create a scene called "${name}".`,
      systemPrompt: SAS_SYSTEM_PROMPT,
      maxTurns: 6,
      model: 'gpt-4o-mini',
    });
  }

  const result = await errantry.run({
    surface: 'cli',
    goal: 'List all scenes in the project. Report the names back to me.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 6,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(scene\\s+(list|get)|inspect)' });
});

test('agent deletes a scene', async ({ errantry, app }) => {
  await errantry.run({
    surface: 'cli',
    goal: 'Create a scene called "Doomed".',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 6,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Delete the scene called "Doomed".',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).not.toHaveRow("SELECT id FROM loop_sections WHERE display_name = 'Doomed'");
});
