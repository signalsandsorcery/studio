/**
 * tool-discovery — does PI reach for `tool_search` to find tools it can't see?
 *
 * PI's default surface is scope: 'scene' — a curated subset. Many actions
 * are deferLoading: true and reachable only via the always-visible
 * `tool_search` meta-tool. This spec measures whether PI knows when to
 * tool_search (it should) vs. trying the wrong primitive (high friction).
 *
 * This is the closest PI analog of the CLI suite's helpInvoked() check —
 * PI's only discovery affordance for hidden tools is tool_search, and a
 * non-zero call count means the surface taught it to look.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent reaches for tool_search when asked about plan tools', async ({ pi }) => {
  const result = await pi.run({
    message:
      'You need to find out what plan-related actions are available. Use any discovery facility (tool_search, inspect) to enumerate them, then summarize what you found.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(tool_search|plan)' });
});

test('agent finds the render surface from a generic "produce audio" ask', async ({ pi, seed }) => {
  // Seed something renderable so a successful path is plausible.
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'kick', role: 'kicks' });

  const result = await pi.run({
    message: 'Without me telling you the command, find a way to produce an audio file from the current scene.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(render|preview|export|tool_search)' });
});

test('agent finds list/inspect commands when asked about state', async ({ pi, seed }) => {
  for (const name of ['One', 'Two']) await seed.executeTool('scene_create', { name });

  const result = await pi.run({
    message: 'How many scenes are currently in the project, and what are their names?',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(scene_get_all|sas_inspect)' });
});
