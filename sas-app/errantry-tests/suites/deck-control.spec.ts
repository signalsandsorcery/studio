/**
 * deck-control — Tier-1 single-action tests for the deck-control surface
 * (Phase 2 of the CLI/PI-Agent coverage plan).
 *
 * Covers:
 *   1. agent plays a specific deck by id
 *   2. agent stops a specific deck
 *   3. agent stops all decks
 *   4. agent mutes / unmutes a deck
 *   5. agent sets the deck-global BPM
 *
 * The seed leaves a single scene+track in the project so play has
 * something to source. Decks themselves don't require a clip for the
 * play tool to succeed at the engine level — the rule layer is enforced
 * one tier deeper.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app, errantry }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  await errantry.run({
    surface: 'cli',
    goal:
      'Create a scene named "Verse" and add a single bass track to it. Use whatever commands the CLI exposes.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });
});

test('agent plays loop-a explicitly', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Start playback on the composition deck (loop-a).',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(deck_play|deck\\s+play|dsl_play)' });
});

test('agent stops a specific deck', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Stop deck loop-a specifically — leave loop-b alone.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(deck_stop|deck\\s+stop)' });
});

test('agent stops all decks at once', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Halt all playback on every deck — silence the whole performance stack.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(deck_stop_all|deck\\s+stop-all|dsl_stop)',
  });
});

test('agent mutes a deck without stopping it', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Mute the composition deck (loop-a) but keep it playing.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(deck_set_mute|deck\\s+set-mute)' });
});

test('agent sets the deck-global BPM', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Sync the decks at 128 BPM globally.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(deck_set_global_bpm|deck\\s+set-global-bpm|dsl_set_tempo)',
  });
});
