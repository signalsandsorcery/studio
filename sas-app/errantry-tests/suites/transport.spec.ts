/**
 * transport — agent operates project-level transport (BPM, play/stop).
 *
 * These scenarios are short and deterministic. Failure here usually means
 * the `sas transport` command surface is hard to find from --help alone,
 * not that the engine misbehaved.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent sets the project tempo to 128 BPM', async ({ errantry, app }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Set the project tempo to 128 BPM.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(transport|bpm|tempo)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow(
    'SELECT tempo FROM projects WHERE tempo = 128 ORDER BY rowid DESC LIMIT 1',
  );
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 6, errors: 2 });
});

test('agent stops playback even when no playback is active', async ({ errantry }) => {
  // Edge case: stop transport when nothing is playing. Should be a no-op
  // success or a clear "already stopped" message — never a hard failure.
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Stop playback. If nothing is currently playing, that is fine.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 6,
    model: 'gpt-4o-mini',
  });

  expect(result.finishReason).toBe('completed');
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(stop|transport)' });
});
