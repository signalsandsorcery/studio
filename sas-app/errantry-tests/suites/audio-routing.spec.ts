/**
 * audio-routing — Tier-1 single-action tests for the audio routing surface.
 *
 * Covers:
 *   1. agent lists output devices
 *   2. agent reads which output channels everything plays on
 *   3. agent reads the current routing config
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent lists audio output devices', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'List every audio output device the engine can use.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 6,
    model: 'gpt-4o-mini',
  });
  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(audio_list_devices|audio\\s+devices)',
  });
});

test('agent reads which output channels the app plays on', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Which output channels of the audio device is the app playing on right now?',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });
  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(audio_get_routing_config|audio\\s+routing-config)',
  });
});

test('agent inspects the audio routing config', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Show me the full audio routing configuration (output device + output channel pair).',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });
  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({
    matches: '(audio_get_routing_config|audio\\s+routing-config)',
  });
});
