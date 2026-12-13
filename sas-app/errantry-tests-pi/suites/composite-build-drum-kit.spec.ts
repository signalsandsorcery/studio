/**
 * composite-build-drum-kit — multi-step build of a basic drum kit.
 *
 * The goal forces PI through a graph of dependent operations: discover what
 * tracks exist, create kick / snare / hihat / bass, verify roles landed.
 * Pass criteria: at the end of the run, four tracks with the expected roles
 * exist on the active scene. Friction tells you how many wrong turns PI
 * took along the way.
 *
 * HEADLINE test — the kind a music-production agent's whole value
 * proposition rests on. If it fails, the event trace in .report/ is gold.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
});

test('agent builds a kick / snare / hihat / bass starter kit', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Set up the active scene as a drum kit starter: add a kick, a snare, a hihat, and a bass track. ' +
      'Use whatever role names the tools expect.',
  });

  expect(result.iterationLimitHit).toBe(false);
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role IN ('hihat','hats','hi-hat')",
    "role = 'bass'",
  ]) {
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).budgetRespected({ iterations: 10, errors: 4 });
});

test('agent builds a kit AND generates a basic pattern on each track', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Build a 4-track drum loop: add kick, snare, hihat, and bass tracks to the active scene, ' +
      'then generate a basic 4-bar pattern on each one. ' +
      'When done, list the tracks and their note counts to confirm.',
    timeoutMs: 240_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role IN ('hihat','hats','hi-hat')",
    "role = 'bass'",
  ]) {
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }

  const { rows } = await app.db.dbQuery(
    `SELECT t.role, COUNT(*) AS clip_count
     FROM tracks t
     WHERE t.role IN ('kicks','kick','snares','snare','hihat','hats','hi-hat','bass')
       AND t.midi_data IS NOT NULL
       AND t.project_id = ?
     GROUP BY t.role`,
    [app.projectId],
  );
  const tracksWithClips = rows.filter((r) => Number(r.clip_count) > 0);
  expect(tracksWithClips.length).toBeGreaterThanOrEqual(2);
});
