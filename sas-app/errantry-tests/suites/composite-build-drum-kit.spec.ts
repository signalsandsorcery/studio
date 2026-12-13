/**
 * composite-build-drum-kit — multi-step build of a basic drum kit.
 *
 * The goal forces the agent through a *graph* of dependent operations:
 *   1. Discover what tracks exist (or don't)
 *   2. Create kick / snare / hihat / bass tracks
 *   3. Verify they were created with the right roles
 *
 * Pass criteria: at the end of the run, four tracks with the expected
 * roles exist on the active scene. Friction tells you how many wrong
 * turns the agent took along the way.
 *
 * This is a HEADLINE test — the kind a music-production CLI's whole
 * value proposition rests on. If it fails, the error trace is gold.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent builds a kick / snare / hihat / bass starter kit', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Set up the active scene as a drum kit starter: add a kick, a snare, a hihat, and a bass track. ' +
      'Use whatever role names the CLI expects.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 20,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // Each role must be present on at least one track. Use the plural canonical
  // form (per src/music-engine/constants/instrument-classification.ts) with
  // singular alternates as fallback for resilience to schema drift.
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role IN ('hats','hihat','hi-hat')",
    "role = 'bass'",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
  // Budget — 4 tracks should be ≤ ~12 turns even with --help detours.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 18, errors: 4 });
});

test('agent builds a kit AND generates a basic pattern on each track', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Build a 4-track drum loop: add kick, snare, hihat, and bass tracks to the active scene, ' +
      'then generate a basic 4-bar pattern on each one. ' +
      'When done, list the tracks and their note counts to confirm.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 30,
    model: 'gpt-4o-mini',
  });

  // We don't require strict passed=true here because generation can be
  // flaky on a weak model. We DO require all 4 tracks exist AND at least
  // 2 of them have MIDI clips with notes. Roles use the plural canonical
  // form with singular alternates as fallback.
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role IN ('hats','hihat','hi-hat')",
    "role = 'bass'",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }

  // MIDI lives on tracks.midi_data (no separate midi_clips table).
  const { rows } = await app.db.dbQuery(
    `SELECT t.role, COUNT(*) AS clip_count
     FROM tracks t
     WHERE t.role IN ('kicks','kick','snares','snare','hats','hihat','hi-hat','bass')
       AND t.midi_data IS NOT NULL
       AND t.project_id = ?
     GROUP BY t.role`,
    [app.projectId],
  );
  const tracksWithClips = rows.filter((r) => Number(r.clip_count) > 0);
  expect(tracksWithClips.length).toBeGreaterThanOrEqual(2);
});
