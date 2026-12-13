/**
 * iterative-revision — PI handles comparative revisions on seeded state.
 *
 * Realistic creative workflows are mostly "modify existing state from a
 * comparative prompt" (double the BPM, drop the snare, swap kick → hihat).
 * Each test seeds deterministic state via direct API calls then issues a
 * revision goal to PI. Friction here measures whether PI knows to inspect
 * before mutating when the user references something by attribute (BPM,
 * role, length).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent doubles the project BPM', async ({ pi, app, seed }) => {
  // Seed tempo via the agent's HTTP surface — there isn't a direct API for
  // tempo set in scene scope, so route through the chat once for setup.
  await pi.run({ message: 'Set the project tempo to 90 BPM.' });

  // Reseat the fixture's project_id in case the prior run mutated it.
  void seed;

  const result = await pi.run({ message: 'Double the current BPM.' });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(bpm|tempo|set_tempo)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow('SELECT tempo FROM projects WHERE tempo = 180 LIMIT 1');
});

test('agent drops the snare from a seeded kit', async ({ pi, app, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'kick', role: 'kicks' });
  await seed.executeTool('dsl_track_create', { name: 'snare', role: 'snares' });
  await seed.executeTool('dsl_track_create', { name: 'hihat', role: 'hats' });

  const result = await pi.run({
    message: 'Drop the snare from this scene — I want only the kick and hihat.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  const { rows: snareRows } = await app.db.dbQuery(
    "SELECT id FROM tracks WHERE role IN ('snares','snare') AND project_id = ?",
    [app.projectId],
  );
  expect(snareRows.length).toBe(0);
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('hats','hihat','hi-hat')",
  ]) {
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
});

test('agent swaps a kick track for a hihat', async ({ pi, app, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'kick', role: 'kicks' });

  const result = await pi.run({
    message: 'Replace the kick with a hihat — same scene.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  const { rows: kickRows } = await app.db.dbQuery(
    "SELECT id FROM tracks WHERE role IN ('kicks','kick') AND project_id = ?",
    [app.projectId],
  );
  expect(kickRows.length).toBe(0);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    "SELECT id FROM tracks WHERE role IN ('hats','hihat','hi-hat') AND project_id = ? LIMIT 1",
    [app.projectId],
  );
});

test('agent extends a scene from 4 to 8 bars', async ({ pi, app, seed }) => {
  await seed.executeTool('scene_create', { name: 'Loop', barLength: 4 });

  const result = await pi.run({ message: 'Make the "Loop" scene 8 bars long instead of 4.' });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(scene|bar|set_bars)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    "SELECT id FROM loop_sections WHERE display_name = 'Loop' AND length_bars = 8 LIMIT 1",
  );
});

test('agent copies a scene as a starting point for a new variation', async ({ pi, app, seed }) => {
  const a = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'A' });
  await seed.executeTool('dsl_track_create', { sceneId: a.sceneId, name: 'kick', role: 'kicks' });
  await seed.executeTool('dsl_track_create', { sceneId: a.sceneId, name: 'bass', role: 'bass' });

  const result = await pi.run({
    message:
      'Create a second scene "B" that has the same tracks as "A". ' +
      'You can either duplicate it or rebuild it — the result should match.',
    timeoutMs: 240_000,
  });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    "SELECT id FROM loop_sections WHERE display_name = 'A' AND project_id = ? LIMIT 1",
    [app.projectId],
  );
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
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
  const matched = rows.filter((r) => Number(r.track_count) >= 2);
  expect(matched.length).toBe(2);
  void result;
});
