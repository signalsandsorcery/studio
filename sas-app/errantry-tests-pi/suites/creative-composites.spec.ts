/**
 * creative-composites — PI uses Phase 5C creative shortcuts (make/revise/summarize).
 *
 * Phase 5C added high-level composite shortcuts (make_beat, revise_track,
 * revise_scene, summarize_project). The chat-plugin's surface exposes these
 * via the same ToolRegistry — this spec measures whether PI's tool list
 * makes them reachable when the user phrases the ask in shortcut-friendly
 * language ("make a chill lo-fi beat") vs. primitive-flavored language
 * ("create a scene, add tracks, ...").
 *
 * If friction here is high, the *tool descriptions* for the shortcuts are
 * the lever — same insight as the CLI suite, different surface.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent uses make beat shortcut to create a vibe scene', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Make a chill lo-fi beat — a fresh scene with kick, bass, and keys, generated as 4 bars. ' +
      'Use the most direct shortcut available.',
    timeoutMs: 240_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(make|compose|beat)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow('SELECT id FROM loop_sections WHERE project_id = ? LIMIT 1', [
    app.projectId,
  ]);
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role = 'bass'",
    "role = 'keys'",
  ]) {
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(app.db).toHaveRow(
      `SELECT id FROM tracks WHERE ${roleClause} AND project_id = ? LIMIT 1`,
      [app.projectId],
    );
  }
});

test('agent emits a make beat plan first then applies it', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Plan out a 128 BPM techno beat (kick + hihat + bass) without applying it. ' +
      'Show me the plan, then apply it after I confirm.',
    timeoutMs: 240_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(plan|sas_create_plan)' });

  for (const roleClause of [
    "role IN ('kicks','kick')",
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

test('agent revises an existing track with a directional prompt', async ({ pi, app, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'bass', role: 'bass' });

  const result = await pi.run({
    message:
      'The bass track is too plain. Revise it to be darker and more aggressive.',
    timeoutMs: 180_000,
  });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(revise|refine|generate|midi)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    "SELECT id FROM tracks WHERE role = 'bass' AND project_id = ? LIMIT 1",
    [app.projectId],
  );
});

test('agent revises every track in a scene with a single direction', async ({ pi, app, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'kick', role: 'kicks' });
  await seed.executeTool('dsl_track_create', { name: 'hihat', role: 'hats' });
  await seed.executeTool('dsl_track_create', { name: 'bass', role: 'bass' });

  const result = await pi.run({
    message:
      'The whole scene should feel more energetic and faster-paced. ' +
      'Revise the entire scene with that direction.',
    timeoutMs: 240_000,
  });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(revise|scene|refine)' });
  for (const roleClause of [
    "role IN ('kicks','kick')",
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

test('agent summarizes the project after building it out', async ({ pi, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'kick', role: 'kicks' });
  await seed.executeTool('dsl_track_create', { name: 'bass', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'keys', role: 'keys' });

  const result = await pi.run({
    message: 'Give me a concise summary of the current project — what scenes and tracks exist.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(summarize|sas_inspect|scene_get_all)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).budgetRespected({ iterations: 6, errors: 2 });
});
