/**
 * history-undo — agent mutates, then undoes.
 *
 * Tests whether the history surface (sas_history_*, sas_history_undo) is
 * discoverable from natural-language asks. PI must (a) make a mutation,
 * (b) discover undo exists, (c) apply it, (d) verify the previous state
 * is restored.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent creates a scene and then undoes the creation', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Create a scene called "Mistake", then undo the creation. The final state should not contain a scene called "Mistake".',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(undo|history|checkpoint|sas_history)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).not.toHaveRow("SELECT id FROM loop_sections WHERE display_name = 'Mistake'");
});
