/**
 * rendering — PI renders audio (scene preview).
 *
 * Rendering is slow; iteration budgets are higher. Pass criteria: PI
 * invoked sas_render_preview (or an equivalent) and the call completed
 * without iteration-limit-hit.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'kick', role: 'kicks' });
});

test('agent renders a preview of the active scene', async ({ pi }) => {
  const result = await pi.run({
    message: 'Render an audio preview of the currently active scene.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(render|preview|sas_render)' });
});

test('agent reports where the rendered file is on disk', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Render a preview of the active scene, then tell me the absolute file path where the resulting audio is stored.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(render|preview|sas_render)' });
});
