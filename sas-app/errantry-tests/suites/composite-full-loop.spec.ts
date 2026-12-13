/**
 * composite-full-loop — end-to-end build of a 128 BPM techno loop.
 *
 * The hardest scenario in the suite. Tests the agent's ability to chain
 * 6+ distinct CLI surfaces:
 *
 *   1. transport — set BPM
 *   2. scene    — confirm/create the scene
 *   3. track    — add 3+ tracks with the right roles
 *   4. generate — produce MIDI on each
 *   5. inspect  — verify state
 *   6. project  — save
 *
 * Pass criteria is intentionally generous (we don't enforce strict
 * note counts) — what we're measuring is whether the CLI's command
 * organization lets a model navigate a realistic creative goal end
 * to end without getting lost.
 *
 * If this consistently fails on gpt-4o-mini, the CLI's discoverability
 * is the bottleneck, not the model.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent builds a 128 BPM techno scene from a single ask', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Build a 128 BPM techno loop in the active scene: ' +
      '(a) set the project tempo to 128, ' +
      '(b) add a kick, hihat, and bass track, ' +
      '(c) generate a 4-bar pattern on each, ' +
      '(d) save the project. ' +
      'When done, summarize what you did.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 35,
    model: 'gpt-4o-mini',
  });

  // We grade this softly — the test is more about EVIDENCE OF NAVIGATION
  // than strict completion. The metrics are the headline.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(bpm|tempo)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'track' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(generate|midi|make)' });

  // BPM persisted.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow('SELECT bpm FROM projects WHERE bpm = 128 LIMIT 1');

  // At least 2 tracks with the requested roles exist.
  const { rows } = await app.db.dbQuery(
    `SELECT id FROM tracks
     WHERE role IN ('kicks','kick','hihat','hats','hi-hat','bass')`,
  );
  expect(rows.length).toBeGreaterThanOrEqual(2);

  // Friction signal — log it for A/B comparisons even when we don't enforce.
  console.log(
    `[composite-full-loop] turns=${result.metrics.turns} ` +
      `errors=${result.metrics.errorsEncountered} ` +
      `recovered=${result.metrics.errorsRecovered} ` +
      `friction=${result.metrics.frictionScore.toFixed(2)}`,
  );
});

test('agent revises the loop after building it', async ({ errantry }) => {
  // Build first.
  await errantry.run({
    surface: 'cli',
    goal:
      'Build a 128 BPM scene with kick / hihat / bass tracks and basic patterns on each.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 30,
    model: 'gpt-4o-mini',
  });

  // Now revise.
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'The hihat is too busy. Revise the hihat pattern to be sparser — half as many notes.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 16,
    model: 'gpt-4o-mini',
  });

  // We're measuring whether the agent finds a "revise" surface (creative
  // shortcuts: revise/refine), not strict outcome.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(revise|refine|generate|hihat)' });
});
