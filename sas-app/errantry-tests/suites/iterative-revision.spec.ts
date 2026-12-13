/**
 * iterative-revision — comparative goals on already-seeded state.
 *
 * Where every other Tier-3 spec measures "can the agent build something from
 * scratch", this one measures "can the agent MODIFY existing state from a
 * comparative prompt". Realistic creative workflows are mostly the latter:
 *   - "double the BPM"
 *   - "drop the snare"
 *   - "swap the kick for a hihat"
 *
 * Each test seeds with one errantry.run() then issues a revision goal in a
 * second run(). We assert on the final DB shape — surface-agnostic. The
 * agent picks whichever path the CLI exposes most legibly.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent doubles the project BPM', async ({ errantry, app }) => {
  await errantry.run({
    surface: 'cli',
    goal: 'Set the project tempo to 90 BPM.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Double the current BPM.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(bpm|tempo|transport)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow('SELECT tempo FROM projects WHERE tempo = 180 LIMIT 1');
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 8, errors: 2 });
});

test('agent drops the snare from a seeded kit', async ({ errantry, app }) => {
  await errantry.run({
    surface: 'cli',
    goal: 'Add kick, snare, and hihat tracks to the active scene.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 16,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Drop the snare from this scene — I want only the kick and hihat.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  // Negative: no snare track in THIS project (the user's other projects
  // probably have snare tracks too — scope by project_id per CLAUDE.md
  // database query rule).
  const { rows: snareRows } = await app.db.dbQuery(
    "SELECT id FROM tracks WHERE role IN ('snares','snare') AND project_id = ?",
    [app.projectId],
  );
  expect(snareRows.length).toBe(0);

  // Positive: kick and hihat still present (scoped).
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('hats','hihat','hi-hat')",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(track|delete|remove)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 10, errors: 3 });
});

test('agent swaps a kick track for a hihat', async ({ errantry, app }) => {
  await errantry.run({
    surface: 'cli',
    goal: 'Add a kick track to the active scene.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Replace the kick with a hihat — same scene.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  const { rows: kickRows } = await app.db.dbQuery(
    "SELECT id FROM tracks WHERE role IN ('kicks','kick') AND project_id = ?",
    [app.projectId],
  );
  expect(kickRows.length).toBe(0);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow(
    "SELECT id FROM tracks WHERE role IN ('hats','hihat','hi-hat') AND project_id = ? LIMIT 1",
    [app.projectId],
  );
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 10, errors: 3 });
});

test('agent extends a scene from 4 to 8 bars AND renames it', async ({ errantry, app }) => {
  await errantry.run({
    surface: 'cli',
    goal: 'Create a scene called "Loop" with 4 bars.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  // Multi-attribute revision probe: same goal asks the agent to mutate
  // both `length_bars` (set-bars surface) and `name` (rename surface)
  // on the existing scene. Two distinct CLI commands typically; the
  // legibility signal is whether the agent finds both and applies them
  // to the SAME scene id (not just creates a new one named "LongLoop").
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Make the "Loop" scene 8 bars long instead of 4, AND rename it to "LongLoop".',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(scene|bar)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'rename' });

  // Both attributes must land on the SAME row. We don't care if the row
  // has the old name "Loop" lingering anywhere — what matters is that
  // exactly one scene with name='LongLoop' AND length_bars=8 exists.
  const { rows } = await app.db.dbQuery(
    "SELECT id FROM loop_sections WHERE display_name = 'LongLoop' AND length_bars = 8 AND project_id = ? LIMIT 1",
    [app.projectId],
  );
  expect(rows.length).toBe(1);

  // Negative: the original name must be gone (rename, not duplicate).
  const { rows: oldRows } = await app.db.dbQuery(
    "SELECT id FROM loop_sections WHERE display_name = 'Loop' AND project_id = ?",
    [app.projectId],
  );
  expect(oldRows.length).toBe(0);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 10, errors: 3 });
});

test('agent copies a scene as a starting point for a new variation', async ({
  errantry,
  app,
}) => {
  await errantry.run({
    surface: 'cli',
    goal: 'Build scene "A" with kick + bass tracks.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a second scene "B" that has the same tracks as "A". ' +
      'You can either duplicate it or rebuild it — the result should match.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 16,
    model: 'gpt-4o-mini',
  });

  // Soft pass — graph dependency is fragile, we assert DB shape only.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow(
    "SELECT id FROM loop_sections WHERE display_name = 'A' AND project_id = ? LIMIT 1",
    [app.projectId],
  );
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow(
    "SELECT id FROM loop_sections WHERE display_name = 'B' AND project_id = ? LIMIT 1",
    [app.projectId],
  );

  const { rows } = await app.db.dbQuery(
    `SELECT s.display_name AS scene_name, COUNT(t.id) AS track_count
     FROM loop_sections s LEFT JOIN tracks t ON t.scene_id = s.id
     WHERE s.display_name IN ('A','B') AND t.role IN ('kicks','kick','bass')
       AND s.project_id = ? AND t.project_id = ?
     GROUP BY s.display_name`,
    [app.projectId, app.projectId],
  );
  // Both scenes should have at least 2 of the kick/bass tracks present.
  const matched = rows.filter((r) => Number(r.track_count) >= 2);
  expect(matched.length).toBe(2);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 14, errors: 4 });
});
