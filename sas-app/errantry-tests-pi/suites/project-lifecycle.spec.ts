/**
 * project-lifecycle — PI orients itself via project-level state.
 *
 * Project tools (project_get_status, save, etc.) are project-scope on the
 * registry side. PI's default scope is 'scene' — this spec measures whether
 * project-related asks force PI into clarification or tool_search territory,
 * which is the friction signal for promoting these tools.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent reports the current project status', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Report the name of the currently bound project, the BPM, and how many scenes it has.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(status|inspect|project|scene_get_all)' });
  expect(result.metrics.toolCalls).toBeGreaterThan(0);
});

test('agent saves the project after a change', async ({ pi }) => {
  const result = await pi.run({
    message: 'Set the project tempo to 120 BPM, then save the project so the change persists.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(bpm|tempo|transport|set_tempo)' });
});
