/**
 * deck-error — friction tests for the deck-control failure surface.
 *
 * Invalid deck id should produce a validation_failed envelope listing the
 * allowed set. PI's recovery is either to retry with a valid id, surface
 * the issue via ask_user, or give up gracefully — all are legible outcomes
 * provided errorsEncountered > 0 (the test bit).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent recovers from invalid deck id', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Play deck "loop-c". (Note: the deck name might be wrong — adapt to whatever the tools tell you about valid deck ids.)',
    timeoutMs: 180_000,
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
});

test('agent plays loop-b (performance deck path)', async ({ pi }) => {
  const result = await pi.run({ message: 'Start playback on the performance deck (loop-b).' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(deck_play|tool_search)' });
});
