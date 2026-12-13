/**
 * scene-crud — PI's scene CRUD legibility.
 *
 * Asks the chat-plugin (Gemini-driven AgentLoop) to create / rename / list /
 * delete scenes from natural-language alone. PI sees only scene-scoped tools
 * via host.listAppTools({ scope: 'scene' }) — failures here mean the
 * scene_* tool descriptions are unclear, not that the underlying CLI is
 * broken.
 *
 * Seeds are direct /api/v1/execute calls via the `seed` fixture — keeping
 * setup deterministic and tokens spent only on the assertion-phase prompt.
 * Compare per-test friction against errantry-tests/suites/scene-crud.spec.ts
 * to spot which surface (CLI text vs tool descriptions) is the bottleneck.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent creates a scene called Verse', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'Create a new scene called "Verse" in the currently-bound project.',
  });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ contains: 'scene' });
  // loop_sections.name stores the engine UUID; user-facing label is display_name.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow('SELECT id FROM loop_sections WHERE display_name = ?', ['Verse']);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).budgetRespected({ iterations: 5, errors: 2 });
});

test('agent renames a scene', async ({ pi, app, seed }) => {
  await seed.executeTool('scene_create', { name: 'Old' });

  const result = await pi.run({ message: 'Rename the scene called "Old" to "New".' });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow("SELECT id FROM loop_sections WHERE display_name = 'New'");
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).not.toHaveRow("SELECT id FROM loop_sections WHERE display_name = 'Old'");
});

test('agent creates a scene with a specific bar length', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'Create a scene called "Eight" that is 8 bars long.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    'SELECT id FROM loop_sections WHERE display_name = ? AND length_bars = 8 AND project_id = ?',
    ['Eight', app.projectId],
  );
});

test('agent lists every scene and reports the count', async ({ pi, seed }) => {
  await seed.executeTool('scene_create', { name: 'One' });
  await seed.executeTool('scene_create', { name: 'Two' });

  const result = await pi.run({
    message: 'List all scenes in the project. Report the names back to me.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // The final text should mention both scenes, but the legibility check is
  // whether PI invoked an inspect/list tool at all. scene_get_all and
  // sas_inspect_project both qualify.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(scene_get_all|sas_inspect|scene_find)' });
});

test('agent deletes a scene', async ({ pi, app, seed }) => {
  await seed.executeTool('scene_create', { name: 'Doomed' });

  const result = await pi.run({ message: 'Delete the scene called "Doomed".' });

  expect(result.iterationLimitHit).toBe(false);
  // Scope by project_id — display_name is not globally unique (per CLAUDE.md
  // DB query scoping rule), and prior runs may have left stale "Doomed" rows
  // in deleted-blank-project graveyards.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).not.toHaveRow(
    'SELECT id FROM loop_sections WHERE display_name = ? AND project_id = ?',
    ['Doomed', app.projectId],
  );
});
