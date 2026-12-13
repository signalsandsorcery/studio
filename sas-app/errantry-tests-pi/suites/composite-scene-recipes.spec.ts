/**
 * composite-scene-recipes — PI handles "scene with X, Y, Z" archetypes.
 *
 * The chat-plugin must (a) create or reuse a scene, (b) add tracks with the
 * right roles for the requested archetype. Role assertions use IN(...)
 * clauses so PI can pick whichever synonym the tool surface produces (e.g.
 * 'kick' vs 'kicks').
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
});

test('agent creates a scene with kick, bass, and snare', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'Create a new scene and add a kick, a bass, and a snare track to it.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role = 'bass'",
    "role IN ('snares','snare')",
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

test('agent creates an ambient scene with pad and lead', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'Create a new scene for an ambient piece. Add an ambient pad track and a lead track.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  for (const roleClause of ["role IN ('pads','pad')", "role = 'lead'"]) {
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
});

test('agent builds a drum-and-bass scene', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Build a drum-and-bass loop in the active scene: add a kick, a snare, hihats, and a bass track.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role IN ('hats','hihat','hi-hat')",
    "role = 'bass'",
  ]) {
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
});

test('agent creates a lo-fi chill scene', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Create a chill lo-fi scene. Add tracks for keys, a bass, and lo-fi drums (kick and hihat are fine).',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  for (const roleClause of [
    "role = 'keys'",
    "role = 'bass'",
    "role IN ('kicks','kick','hats','hihat','hi-hat')",
  ]) {
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
});

test('agent builds a full-band scene', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'Set up a full-band scene: a bass, drums (kick and snare), keys, and a lead instrument.',
    timeoutMs: 240_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  for (const roleClause of [
    "role = 'bass'",
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role = 'keys'",
    "role = 'lead'",
  ]) {
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
});

test('agent creates a percussion-only scene', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Create a percussion-only scene with a kick, snare, hihats, and an extra percussion track. ' +
      'No melodic instruments.',
    timeoutMs: 240_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('snares','snare')",
    "role IN ('hats','hihat','hi-hat')",
    "role IN ('perc','percussion')",
  ]) {
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
  // Negative — no melodic instrument should have leaked in.
  const { rows: melodicRows } = await app.db.dbQuery(
    "SELECT id FROM tracks WHERE role IN ('bass','keys','lead','pads','pad') AND project_id = ?",
    [app.projectId],
  );
  expect(melodicRows.length).toBe(0);
});
