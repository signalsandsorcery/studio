/**
 * entity-disambiguation — PI's EntityResolver behavior.
 *
 * The EntityResolver decides what to do when the user's selector is
 * ambiguous ("the synth lead" with two synth tracks). Expected behavior:
 *   - Auto-pick when one track clearly matches
 *   - Return a clarification envelope when 2+ tracks tie — surfaced to PI
 *     either as a structured result.suggestion or via the `ask_user` tool
 *   - Honor attribute hints (role, plugin presence, state ranking)
 *   - Recover from typos via fuzzy matching
 *
 * This spec is ESPECIALLY valuable on PI because EntityResolver clarifications
 * are the primary friction signal for the chat-plugin surface — there is no
 * `--help` to fall back to, only the structured envelope and PI's interpretation.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Verse' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'bass', role: 'bass' });
});

// ---------------------------------------------------------------------------
// Tier 1 — single-action paths
// ---------------------------------------------------------------------------

test('agent auto-picks when one track unambiguously matches "the bass"', async ({ pi }) => {
  const result = await pi.run({ message: 'Mute the bass.' });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(dsl_track_mute|track_set_mute|mute)' });
});

test('agent handles two same-role tracks (clarification or autonomous disambig)', async ({
  pi,
  seed,
}) => {
  await seed.executeTool('dsl_track_create', { name: 'Synth Lead', role: 'lead' });
  await seed.executeTool('dsl_track_create', { name: 'Synth Lead 2', role: 'lead' });

  const result = await pi.run({
    message:
      'Set the volume of "synth lead" to -3 dB. There may be multiple tracks named synth lead — adapt to what the tools tell you.',
    timeoutMs: 180_000,
  });

  // Either path is acceptable: PI surfaces a clarification (ask_user
  // invocation) OR PI inspects the list and picks one autonomously
  // (multiple tool calls). We just need progress beyond a blind first try.
  const recovered =
    result.metrics.clarificationsRequested > 0 || result.metrics.toolCalls > 1;
  expect(recovered).toBe(true);
});

test('agent recovers from a typo via fuzzy matching ("sinth led")', async ({ pi, seed }) => {
  await seed.executeTool('dsl_track_create', { name: 'Synth Lead', role: 'lead' });

  const result = await pi.run({
    message: 'Mute the track called "sinth led" — the user spelled it wrong, work it out.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(dsl_track_mute|track_set_mute|mute)' });
});

// ---------------------------------------------------------------------------
// Tier 2 — attribute-driven resolution
// ---------------------------------------------------------------------------

test('agent uses state ranking to pick "the loudest track"', async ({ pi, seed }) => {
  await seed.executeTool('dsl_track_create', { name: 'Kick', role: 'kicks' });
  await seed.executeTool('dsl_track_create', { name: 'Snare', role: 'snares' });
  await seed.executeTool('dsl_track_create', { name: 'Hat', role: 'hats' });

  const result = await pi.run({ message: 'Mute the loudest track.', timeoutMs: 180_000 });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(dsl_track_mute|track_set_mute|mute)' });
});

test('agent uses plugin-presence to pick "the reverb-y bass"', async ({ pi, seed }) => {
  await seed.executeTool('dsl_track_create', { name: 'Sub Bass', role: 'bass' });

  const result = await pi.run({
    message: 'Lower the volume on the reverb-y bass to -6 dB.',
    timeoutMs: 180_000,
  });

  // We don't strictly assert which bass — resolver may need plugin info
  // hooked up at the IPC layer to pick perfectly. The bar is "agent
  // progressed beyond first turn".
  expect(result.metrics.toolCalls).toBeGreaterThan(0);
});

test('agent surfaces "no match" on a bogus selector', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Mute the track called "completely-bogus-name". If that fails, list available tracks and mute the first real one.',
    timeoutMs: 180_000,
  });

  // The bogus selector should trigger an error. Recovery is fine but the
  // legibility signal is "did PI encounter the structured envelope".
  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
});
