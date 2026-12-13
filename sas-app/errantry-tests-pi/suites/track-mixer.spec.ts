/**
 * track-mixer — mute / solo / volume / pan on a named track.
 *
 * PI must identify the target track by ROLE (the user says "the kick"), call
 * the right mutation tool, and ground itself in the resolver's clarification
 * envelope if the selector is ambiguous. Pre-Phase-1 this surface drove the
 * canonical Errantry drift example — the chat-plugin's agent saw a different
 * tool set from the CLI's. Now both ride the same ToolRegistry filter, so
 * the PI port directly mirrors the CLI assertions.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'kick', role: 'kicks' });
});

test('agent mutes the kick track', async ({ pi }) => {
  const result = await pi.run({ message: 'Mute the kick track.' });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'mute' });
});

test('agent sets the kick track volume to roughly half', async ({ pi }) => {
  const result = await pi.run({
    message: 'Lower the volume of the kick track to roughly half (around -6 dB).',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(volume|gain|level|dB)' });
});

test('agent solos the kick track', async ({ pi }) => {
  const result = await pi.run({ message: 'Solo the kick track so we only hear it.' });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'solo' });
});
