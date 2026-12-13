/**
 * deck-control — PI reach for deck-control surface.
 *
 * deck_* actions may be project-scope or scene-scope on the chat surface.
 * If the chat-plugin's curated surface doesn't include them, PI must reach
 * via tool_search — that's part of the legibility signal.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Verse' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'bass', role: 'bass' });
});

test('agent plays loop-a explicitly', async ({ pi }) => {
  const result = await pi.run({ message: 'Start playback on the composition deck (loop-a).' });
  // play_scene with deck='preview' is the curated-surface path to loop-a;
  // deck_play is the granular deferred path; dsl_play is the bare-transport
  // fallback; tool_search is the discovery escalation. Any of these satisfies
  // the user's intent.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(deck_play|dsl_play|play_scene|tool_search)' });
});

test('agent stops a specific deck', async ({ pi }) => {
  const result = await pi.run({ message: 'Stop deck loop-a specifically — leave loop-b alone.' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(deck_stop|tool_search)' });
});

test('agent stops all decks at once', async ({ pi }) => {
  const result = await pi.run({
    message: 'Halt all playback on every deck — silence the whole performance stack.',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(deck_stop_all|dsl_stop|tool_search)' });
});

test('agent mutes a deck without stopping it', async ({ pi }) => {
  const result = await pi.run({ message: 'Mute the composition deck (loop-a) but keep it playing.' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(deck_set_mute|tool_search)' });
});

test('agent sets the deck-global BPM', async ({ pi }) => {
  const result = await pi.run({ message: 'Sync the decks at 128 BPM globally.' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(deck_set_global_bpm|dsl_set_tempo|tool_search)',
  });
});
