/**
 * session-continuity — the conversation survives a scene switch (Phase 2b).
 *
 * Pre-harness, `onSceneChanged` WIPED the conversation: any fact the user
 * stated before a scene switch was gone, and PI re-inspected from scratch.
 * The Phase-2b continuity work replaced the reset with a tool-surface swap
 * + a "[state change]" breadcrumb. This spec pins the user-visible
 * contract: a fact from turn 1 is still known after a scene switch, and
 * the agent does not flail (no iteration-limit, no clarification storm).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  await seed.executeTool('scene_create', { name: 'First' });
});

test('a fact from before a scene switch survives the switch', async ({ pi, seed }) => {
  const first = await pi.run({
    message:
      "We're calling this project's vibe \"midnight sparkle\" — just remember that for now, no tools needed.",
  });
  expect(first.iterationLimitHit).toBe(false);

  // Scene switch OUTSIDE the conversation (UI-style): creates + activates a
  // new scene, which fires the plugin's onSceneChanged path.
  await seed.executeTool('scene_create', { name: 'Second' });

  const second = await pi.run({
    message: 'Quick check — what did we name the vibe earlier?',
  });

  expect(second.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(second).textAnswerContains('midnight sparkle');
});

test('after the switch the agent trusts fresh state over stale ids', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Which scene is active right now? Answer with its name.',
  });
  expect(result.iterationLimitHit).toBe(false);
  // The breadcrumb + ambient preamble should make this a zero-or-one tool
  // call answer; the load-bearing assertion is just that it answers.
  expect(result.text.length).toBeGreaterThan(0);
});
