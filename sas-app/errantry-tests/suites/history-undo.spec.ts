/**
 * history-undo — agent makes a change, then undoes it.
 *
 * Tests whether the CLI's history / checkpoint surface is discoverable.
 * The agent must (a) make a mutation, (b) discover undo exists, (c)
 * apply it, (d) verify the previous state is restored.
 *
 * If undo is hard to find, this scenario fails — and the recovery
 * surface is exactly the kind of thing agents need to trust before
 * making bigger changes.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent creates a scene and then undoes the creation', async ({ errantry, app }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a scene called "Mistake", then undo the creation. The final state should not contain a scene called "Mistake".',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(undo|history|checkpoint)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).not.toHaveRow("SELECT id FROM loop_sections WHERE display_name = 'Mistake'");
});
