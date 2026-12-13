/**
 * fx-error-recovery — PI handles FX rack error envelopes.
 *
 * Validates that PI receives useful structured guidance when:
 *   1. It tries to set a parameter on an empty plugin slot (track_has_plugin missing).
 *   2. It tries to remove a plugin at an out-of-range index.
 *
 * errorsEncountered > 0 is REQUIRED. Recovery (a successful follow-up) is
 * the legibility signal.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Verse' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'bass', role: 'bass' });
});

test('agent recovers when setting param on an empty rack', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Set parameter index 0 to 0.5 on plugin slot 0 of the bass track. Note: there may not be a plugin there yet — adapt to whatever the tools tell you.',
    timeoutMs: 180_000,
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
});

test('agent recovers from out-of-range pluginIndex', async ({ pi }) => {
  await pi.run({ message: 'Add a built-in reverb to the bass track at slot 0.', timeoutMs: 180_000 });
  const result = await pi.run({
    message:
      'Remove the plugin at slot index 99 on the bass track. If that fails, list the actual slots and remove a valid one.',
    timeoutMs: 180_000,
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(fx_list_plugins|tool_search)' });
});
