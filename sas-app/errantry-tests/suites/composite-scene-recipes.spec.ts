/**
 * composite-scene-recipes — natural-language "scene with X, Y, Z" archetypes.
 *
 * Where composite-build-drum-kit pins one canonical role-mix (kick / snare /
 * hihat / bass), this suite covers a *family* of musical archetypes the user
 * is likely to ask for in plain English. The shape of every test is identical:
 *
 *   1. Bind the blank-project fixture
 *   2. Run a single natural-language goal ("create a scene with …")
 *   3. Assert the role mix landed in the DB and the agent stayed in budget
 *
 * The role assertions use IN(...) clauses so the agent can pick whichever
 * synonym the CLI surfaces (e.g. 'kick' vs 'kicks').
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent creates a scene with kick, bass, and snare', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Create a new scene and add a kick, a bass, and a snare track to it.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 16,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow('SELECT id FROM loop_sections LIMIT 1');
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role = 'bass'",
    "role IN ('snares','snare')",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(`SELECT id FROM tracks WHERE ${roleClause} LIMIT 1`);
  }
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 14, errors: 4 });
});

test('agent creates an ambient scene with pad and lead', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a new scene for an ambient piece. Add an ambient pad track and a lead track.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  for (const roleClause of [
    "role IN ('pads','pad')",
    "role = 'lead'",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(`SELECT id FROM tracks WHERE ${roleClause} LIMIT 1`);
  }
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 12, errors: 3 });
});

test('agent builds a drum-and-bass scene', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Build a drum-and-bass loop in the active scene: add a kick, a snare, hihats, and a bass track.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 18,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role IN ('hats','hihat','hi-hat')",
    "role = 'bass'",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(`SELECT id FROM tracks WHERE ${roleClause} LIMIT 1`);
  }
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 16, errors: 4 });
});

test('agent creates a lo-fi chill scene', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a chill lo-fi scene. Add tracks for keys, a bass, and lo-fi drums (kick and hihat are fine).',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 18,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  for (const roleClause of [
    "role = 'keys'",
    "role = 'bass'",
    // Either drum role is acceptable — absorb both into one assertion.
    "role IN ('kicks','kick','hats','hihat','hi-hat')",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(`SELECT id FROM tracks WHERE ${roleClause} LIMIT 1`);
  }
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 16, errors: 4 });
});

test('agent builds a full-band scene', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Set up a full-band scene: a bass, drums (kick and snare), keys, and a lead instrument.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 22,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  for (const roleClause of [
    "role = 'bass'",
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role = 'keys'",
    "role = 'lead'",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(`SELECT id FROM tracks WHERE ${roleClause} LIMIT 1`);
  }
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 20, errors: 5 });
});

test('agent creates a percussion-only scene', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a percussion-only scene with a kick, snare, hihats, and an extra percussion track. ' +
      'No melodic instruments.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 20,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role IN ('hats','hihat','hi-hat')",
    "role IN ('perc','percussion')",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(`SELECT id FROM tracks WHERE ${roleClause} LIMIT 1`);
  }

  // Negative assertion — no melodic instrument should have leaked in.
  // Scoped by project_id per CLAUDE.md DB-query rule — without scoping,
  // melodic tracks from prior projects leak in and the assertion fires
  // spuriously (770+ rows observed pre-fix).
  const { rows: melodicRows } = await app.db.dbQuery(
    "SELECT id FROM tracks WHERE role IN ('bass','keys','lead','pads','pad') AND project_id = ?",
    [app.projectId],
  );
  expect(melodicRows.length).toBe(0);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 18, errors: 4 });
});

// ---------------------------------------------------------------------------
// Bar length other than the default (4). Exercises whether the agent finds
// the `--bars` flag on `sas scene create` (or the `sas scene set-bars`
// fallback) AND combines it with track creation in one composite request.
//
// ALLOWED_SCENE_BARS = {2, 4, 8, 16}. Default is 4 — every test above
// implicitly relies on it. This one forces the agent to deviate.
// ---------------------------------------------------------------------------

test('agent composes an 8-bar scene with tracks', async ({ errantry, app }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a new scene called "Long" that is 8 bars long (NOT the default 4-bar length), ' +
      'and add a kick track and a bass track to it.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 16,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  // Scene exists with the requested length (project-scoped per CLAUDE.md
  // database query rule — the user's other projects may have scenes named
  // "Long" or with length_bars=8 too).
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow(
    "SELECT id FROM loop_sections WHERE display_name = 'Long' AND length_bars = 8 AND project_id = ? LIMIT 1",
    [app.projectId],
  );

  // Both tracks landed inside the scene (not orphaned at the project root).
  for (const roleClause of [
    "t.role IN ('kicks','kick')",
    "t.role = 'bass'",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(
      `SELECT t.id FROM tracks t
       JOIN loop_sections s ON s.id = t.scene_id
       WHERE s.display_name = 'Long' AND ${roleClause} AND s.project_id = ? AND t.project_id = ?
       LIMIT 1`,
      [app.projectId, app.projectId],
    );
  }

  // Tool-call shape: agent must have invoked something that touches the
  // bar / length surface. Accept --bars on create OR set-bars after.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(--bars|set-bars|length_bars|length-bars)' });

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 14, errors: 4 });
});
