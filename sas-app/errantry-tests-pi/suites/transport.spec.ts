/**
 * transport — agent operates project-level transport (BPM, play/stop).
 *
 * Transport tools (tempo, play, stop) are project-scope on the CLI side but
 * frequently asked for in scene-scoped chats. If PI can't find them, watch
 * for clarificationsRequested spikes — a clear signal that transport tools
 * should be promoted into the scene scope or surfaced via tool_search hints
 * inside the scene-scope set.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent sets the project tempo to 128 BPM', async ({ pi, app }) => {
  const result = await pi.run({ message: 'Set the project tempo to 128 BPM.' });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(transport|bpm|tempo|set_tempo)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    'SELECT tempo FROM projects WHERE tempo = 128 ORDER BY rowid DESC LIMIT 1',
  );
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).budgetRespected({ iterations: 5, errors: 2 });
});

test('agent stops playback even when nothing is playing', async ({ pi }) => {
  const result = await pi.run({
    message: 'Stop playback. If nothing is currently playing, that is fine.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(stop|transport|dsl_stop)' });
});
