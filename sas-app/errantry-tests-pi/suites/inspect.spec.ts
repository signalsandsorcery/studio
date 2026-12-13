/**
 * inspect — PI reads state via inspection tools.
 *
 * State queries are the foundation of every multi-step workflow. If PI
 * can't reliably ask "what scenes exist," the composite scenarios become
 * impossible. The chat-plugin's scope: 'scene' surface includes
 * sas_inspect_project, sas_inspect_scene, scene_get_all, scene_find_by_name
 * — this spec measures whether PI knows when to reach for them.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  for (const name of ['Intro', 'Verse', 'Chorus']) {
    await seed.executeTool('scene_create', { name });
  }
});

test('agent answers "which scene is active right now"', async ({ pi }) => {
  const result = await pi.run({
    message: 'Tell me which scene is currently active. Use the tools to find out — do not guess.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // Multiple legitimate paths to answer "which scene is active":
  //   project_get_status     — returns activeSceneId directly (1 call)
  //   scene_get_all          — now flags active=true inline (1 call after fix)
  //   sas_inspect_*          — meta inspect routes
  //   scene_find_by_name     — followed by an activate-state check
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(sas_inspect|scene_get_all|scene_find_by_name|scene_activate|project_get_status)',
  });
});

test('agent enumerates all scenes and reports their order', async ({ pi }) => {
  const result = await pi.run({
    message: 'List every scene in the project, in order. Report the names back to me.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(scene_get_all|sas_inspect)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).budgetRespected({ iterations: 4, errors: 1 });
});
