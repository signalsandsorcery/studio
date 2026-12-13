/**
 * track-crud — agent creates / lists / deletes tracks.
 *
 * Tracks always live inside a scene. Each test starts with a fresh
 * blank-project fixture and a scene the agent must create or query
 * before it can operate on tracks. That dependency is the *point* —
 * if the CLI doesn't expose scene IDs cleanly, the agent stalls.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent adds a track with explicit name + role + color to the active scene', async ({ errantry, app }) => {
  // Multi-attribute probe: exercises --name, --role, AND --color on
  // dsl_track_create in one goal. Each attribute is checked
  // independently so the failure message identifies which flag the
  // agent missed (e.g. role=kicks but display_name=null → --name
  // wasn't discovered).
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Add a kick-drum track to the currently active scene. ' +
      'Name it "Punchy Kick", give it the role "kicks", and color it "#ff0066".',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(track|tracks)' });

  const { rows } = await app.db.dbQuery(
    `SELECT display_name, role, color FROM tracks
     WHERE display_name = ? AND project_id = ?`,
    ['Punchy Kick', app.projectId],
  );
  expect(rows.length).toBeGreaterThan(0);
  const track = rows[0] as { display_name: string; role: string | null; color: string | null };
  expect(track.display_name).toBe('Punchy Kick');
  // role taxonomy uses plural canonical form `kicks`; accept either.
  expect(['kicks', 'kick']).toContain(track.role);
  expect((track.color ?? '').toLowerCase()).toBe('#ff0066');
});

test('agent lists all tracks across scenes', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'How many tracks exist in the project right now? List them all and report the count.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(track\\s+(list|get)|inspect)' });
});

test('agent deletes a specific track by name', async ({ errantry, app }) => {
  // Seed: ask the agent to create a "doomed-track" first
  await errantry.run({
    surface: 'cli',
    goal: 'Create a track called "doomed-track" with the role "lead" in the active scene.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Delete the track called "doomed-track" from the project.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).not.toHaveRow(
    "SELECT id FROM tracks WHERE display_name = 'doomed-track'",
  );
});
