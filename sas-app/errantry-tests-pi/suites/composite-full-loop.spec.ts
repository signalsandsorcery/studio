/**
 * composite-full-loop — end-to-end build of a 128 BPM techno loop.
 *
 * The hardest scenario in the PI suite. Tests the chat-plugin's ability to
 * chain 6+ distinct tool surfaces: transport (BPM) → scene → track ×3 →
 * generate ×3 → inspect → save. Pass criteria is intentionally generous —
 * what we're measuring is whether PI's tool organization lets the
 * chat-plugin navigate a realistic creative goal end-to-end without
 * getting lost.
 *
 * If this consistently iteration-limit-hits, the bottleneck is in the
 * tool-set's organization, not the LLM.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
});

test('agent builds a 128 BPM techno scene from a single ask', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Build a 128 BPM techno loop in the active scene: ' +
      '(a) set the project tempo to 128, ' +
      '(b) add a kick, hihat, and bass track, ' +
      '(c) generate a 4-bar pattern on each, ' +
      '(d) save the project. ' +
      'When done, summarize what you did.',
    timeoutMs: 300_000,
  });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(bpm|tempo|set_tempo)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(track|dsl_track_create)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(generate|midi|make)' });

  const { rows } = await app.db.dbQuery(
    `SELECT id FROM tracks
     WHERE role IN ('kicks','kick','hihat','hats','hi-hat','bass')
       AND project_id = ?`,
    [app.projectId],
  );
  expect(rows.length).toBeGreaterThanOrEqual(2);

  console.log(
    `[composite-full-loop] iterations=${result.metrics.iterations} ` +
      `errors=${result.metrics.errorsEncountered} ` +
      `recovered=${result.metrics.errorsRecovered} ` +
      `friction=${result.metrics.frictionScore.toFixed(2)}`,
  );
});

test('agent revises the loop after building it', async ({ pi }) => {
  await pi.run({
    message:
      'Build a 128 BPM scene with kick / hihat / bass tracks and basic patterns on each.',
    timeoutMs: 300_000,
  });

  const result = await pi.run({
    message: 'The hihat is too busy. Revise the hihat pattern to be sparser — half as many notes.',
    timeoutMs: 180_000,
  });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(revise|refine|generate|hihat|midi)' });
});
