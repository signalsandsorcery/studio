/**
 * track-crud — PI adds / lists / deletes tracks inside a scene.
 *
 * Tracks always live inside a scene. The first test seeds a scene via direct
 * /api/v1/execute and asserts PI can add a track to it; the others test the
 * inspect → identify → mutate loop that's the most-common cause of friction
 * (when an inspect surface doesn't expose track IDs, downstream mutations
 * stall).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  // Every track test needs at least one scene to anchor to. Create one
  // up-front and activate it so PI's auto-bound sceneId injection
  // (panel-tools.ts) targets it.
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', {
    name: 'Active',
  });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
});

test('agent adds a kick track to the active scene', async ({ pi, app }) => {
  const result = await pi.run({ message: 'Add a "kick" track to the currently active scene.' });

  expect(result.iterationLimitHit).toBe(false);
  // dsl_track_create is the empty-track path; add_instrument is the
  // AI-composed-track path (the system prompt's preferred composite for
  // "add a kick" / "add a bass"). Either satisfies the intent.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(track|dsl_track_create|add_instrument)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    "SELECT role FROM tracks WHERE role = 'kicks' OR role = 'kick' LIMIT 1",
  );
});

test('agent lists all tracks across scenes', async ({ pi, seed }) => {
  // Seed two tracks so listing has interesting state.
  await seed.executeTool('dsl_track_create', { name: 'a', role: 'kicks' });
  await seed.executeTool('dsl_track_create', { name: 'b', role: 'bass' });

  const result = await pi.run({
    message: 'How many tracks exist in the project right now? List them all and report the count.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(list_tracks|scene_get_tracks|sas_inspect)' });
});

test('agent deletes a specific track by name', async ({ pi, app, seed }) => {
  await seed.executeTool('dsl_track_create', { name: 'doomed-track', role: 'lead' });

  const result = await pi.run({
    message: 'Delete the track called "doomed-track" from the project.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).not.toHaveRow(
    "SELECT id FROM tracks WHERE display_name = 'doomed-track'",
  );
});
