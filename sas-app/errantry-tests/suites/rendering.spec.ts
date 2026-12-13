/**
 * rendering — agent renders audio (scene preview, transition).
 *
 * Rendering is slow and expensive — these scenarios use higher max_turns
 * because the agent often needs to verify the render finished before
 * reporting success.
 *
 * The bar is "did the agent invoke a render-shaped command and did the
 * render complete." We don't assert on audio content (Tier 2).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app, errantry }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  await errantry.run({
    surface: 'cli',
    goal: 'Add a kick track to the active scene and generate a basic 4-bar pattern on it.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });
});

test('agent renders a preview of the active scene', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Render an audio preview of the currently active scene.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(render|preview)' });
});

test('agent reports where the rendered file is on disk', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Render a preview of the active scene, then tell me the absolute file path where the resulting audio is stored.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(render|preview)' });
  // Final assistant text should mention a path — we can't easily assert
  // but a successful render+report flow is the signal.
});
