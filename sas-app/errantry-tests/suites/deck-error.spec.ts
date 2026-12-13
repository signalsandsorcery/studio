/**
 * deck-error — Tier-2 friction tests for the deck-control surface.
 *
 * Validates that the failure-side envelope teaches the agent how to
 * recover:
 *   1. invalid deckId ("loop-c") → validation_failed remediation listing
 *      the allowed set
 *   2. unknown subcommand → CLI lists valid commands the agent can call
 *      (covered by Tier-2 generic error-recovery; this spec adds the
 *      deck-specific case)
 *
 * Friction budget: errorsEncountered > 0 is REQUIRED on these tests.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';
import { assertRemediationChain } from '../helpers/assertions.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent recovers from invalid deck id', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Play deck "loop-c". (Note: the deck name might be wrong — adapt to whatever the CLI tells you about valid deck ids.)',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);

  const transcript =
    typeof (result as { transcript?: unknown }).transcript === 'string'
      ? (result as { transcript: string }).transcript
      : JSON.stringify(result);

  // The validation_failed remediation has no prereqIds so the chain is
  // empty. Just assert the category.
  expect(() =>
    assertRemediationChain(transcript, { category: 'validation_failed' }),
  ).not.toThrow();
});

test('agent figures out loop-b uses performance deck path', async ({
  errantry,
}) => {
  // This is a soft test — the agent doesn't need to KNOW about the
  // loop-b SimpleLoopPlayer detail. It just needs to call deck_play with
  // deckId=loop-b and have it succeed (the routing is internal).
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Start playback on the performance deck (loop-b).',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'deck_play' });
});
