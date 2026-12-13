/**
 * midi-generation — PI generates MIDI patterns on tracks.
 *
 * Generation is the highest-token-cost surface in the PI suite — these
 * tests exercise (a) PI choosing the right generate tool from the scene
 * scope, (b) targeting the right track, (c) producing > 0 notes. We don't
 * assert on the musical content; the bar is "did MIDI land on the right
 * row."
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'kick', role: 'kicks' });
});

test('agent generates a 4-on-the-floor kick pattern', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Generate a 4-on-the-floor kick drum pattern on the kick track. The pattern should be 4 bars long.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(generate|midi|pattern|drums)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    `SELECT id FROM tracks
     WHERE role IN ('kicks','kick') AND midi_data IS NOT NULL AND project_id = ? LIMIT 1`,
    [app.projectId],
  );
});

test('agent generates a bassline with a stylistic prompt', async ({ pi }) => {
  const result = await pi.run({
    message: 'Add a bass track and generate a syncopated funk bassline on it. 4 bars.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(track|generate|midi)' });
});
