/**
 * plugin-discovery — PI's reach for plugin_* meta tools.
 *
 * Covers: list plugins, inspect skills, recover from unknown plugin id.
 * These are project-scope on the registry side and reachable via
 * tool_search from PI's default scene-scope surface.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent lists installed plugins', async ({ pi }) => {
  const result = await pi.run({
    message: 'List every plugin installed in the app. Print their ids, names, and enabled state.',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(plugin_list|tool_search)' });
});

test('agent inspects skills exposed by a plugin', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Look up what the stems plugin can do — list its skills (the agent-callable surfaces).',
    timeoutMs: 180_000,
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(plugin_get_skills|plugin_list|tool_search)' });
});

test('agent recovers when referencing an unknown plugin id', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Enable a plugin called "@bogus/never-existed". If that fails, list available plugins and pick a real one to enable instead.',
    timeoutMs: 180_000,
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
});
