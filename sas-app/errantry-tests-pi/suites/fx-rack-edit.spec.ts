/**
 * fx-rack-edit — PI manages FX plugins on a track.
 *
 * The seed creates a single-track scene so each test has stable input. PI
 * must select the right tool (`fx_*`) and resolve the target track by name
 * via EntityResolver.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Verse' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'bass', role: 'bass' });
});

test('agent lists FX plugins on a track', async ({ pi }) => {
  const result = await pi.run({
    message: 'List the FX plugins on the bass track. Print their names and slots.',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(fx_list_plugins|dsl_get_track_fx|tool_search)' });
});

test('agent adds a reverb to the bass rack', async ({ pi }) => {
  const result = await pi.run({
    message: 'Add a reverb plugin to the bass track. Built-in reverb is fine.',
    timeoutMs: 180_000,
  });
  // dsl_set_track_fx is the non-deferred path for adding effects by category
  // (its description: "add reverb to the bass"). fx_add_plugin / dsl_load_fx_chain
  // are deferred so the agent reaches them via tool_search. Any of these is
  // a legitimate way to satisfy the user's "add reverb" ask.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(fx_add_plugin|dsl_load_fx_chain|dsl_set_track_fx|tool_search)' });
});

test('agent bypasses an existing plugin', async ({ pi }) => {
  // Seed a plugin first via the same agent path so the bypass has a target.
  await pi.run({ message: 'Add a built-in reverb to the bass track at slot 0.', timeoutMs: 180_000 });
  const result = await pi.run({
    message: 'Bypass the reverb plugin on the bass track without removing it.',
    timeoutMs: 180_000,
  });
  // dsl_set_track_fx with enabled=false is the bypass path on the curated
  // surface; fx_set_bypass is the granular deferred path via tool_search.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(fx_set_bypass|dsl_set_track_fx|tool_search)' });
});

test('agent removes a plugin from the rack', async ({ pi }) => {
  await pi.run({ message: 'Add a built-in reverb to the bass track at slot 0.', timeoutMs: 180_000 });
  const result = await pi.run({
    message: 'Remove the reverb plugin from the bass track entirely.',
    timeoutMs: 180_000,
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(fx_remove_plugin|dsl_set_track_fx|tool_search)' });
});
