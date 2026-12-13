/**
 * transition-crud — agent-legibility tests for the transition-as-scene surface.
 *
 * A transition IS a scene: a `loop_sections` row with scene_type='transition'
 * (Migration 073) bridging transition_from_scene_id → transition_to_scene_id,
 * authored in the TARGET scene's key. The legacy transitions-table pipeline
 * (create_transition / list_transitions / transition_set_metadata /
 * transition_set_chords / delete_transition / transition_select) was DELETED.
 * The surface under test:
 *   - create_transition_scene(fromScene, toScene, barLength ∈ {2,4,8,16});
 *     fromScene may equal toScene (turnaround/fill)
 *   - scene_get_all rows carry sceneType + transitionFromSceneId/ToSceneId;
 *     sas_inspect_scene on a transition returns a `transition` block
 *   - deletion is plain scene_delete (no dedicated transition-delete tool)
 *
 * Covers:
 *   1. agent creates a 4-bar transition between two scenes
 *   2. agent lists the transitions and reports their endpoints
 *   3. agent deletes a transition (scene_delete path; endpoints survive)
 *   4. agent creates a 2-bar turnaround (fromScene == toScene)
 *
 * Seeds are LLM-less /api/v1/execute calls (same idiom as inspect-open.spec.ts)
 * so the agent's job is the *single action* under test.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import type { SeedFixture } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

interface SeedEnvelope {
  changes?: Record<string, unknown>;
}

/**
 * Run a seed tool; when it returns an async-job envelope ({ changes.jobId }),
 * block on wait_for_job until the job is terminal so later seeds (and the
 * probe ask) observe the finished state. Returns the terminal `changes`.
 */
async function seedRun(
  seed: SeedFixture,
  action: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const res = await seed.executeTool<SeedEnvelope>(action, params);
  const changes = res?.changes ?? {};
  const jobId = typeof changes.jobId === 'string' ? changes.jobId : null;
  if (!jobId) return changes;
  for (let round = 0; round < 6; round++) {
    const wait = await seed.executeTool<SeedEnvelope>('wait_for_job', {
      jobId,
      timeoutSeconds: 60,
    });
    const status = wait?.changes?.status;
    if (status === 'completed') {
      const result = wait?.changes?.result as SeedEnvelope | undefined;
      return result?.changes ?? changes;
    }
    if (status === 'failed' || status === 'cancelled') {
      throw new Error(
        `[seed] ${action} job ${String(status)}: ${String(wait?.changes?.error ?? 'unknown error')}`,
      );
    }
  }
  throw new Error(`[seed] ${action} job ${jobId} not terminal after 6 wait_for_job rounds`);
}

/** Transition row bridging Verse → Drop (id joins are the sanctioned exception to project scoping). */
const VERSE_TO_DROP_SQL = `
  SELECT t.id FROM loop_sections t
    JOIN loop_sections f ON f.id = t.transition_from_scene_id
    JOIN loop_sections d ON d.id = t.transition_to_scene_id
   WHERE t.scene_type = 'transition'
     AND f.display_name = 'Verse'
     AND d.display_name = 'Drop'
     AND t.project_id = ?`;

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  // Two plain scenes. create_transition_scene has NO source-has-tracks gate
  // (that belonged to the deleted legacy workflow), so no track seeding needed.
  await seedRun(seed, 'scene_create', { name: 'Verse' });
  await seedRun(seed, 'scene_create', { name: 'Drop' });
});

test('agent creates a 4-bar transition between two scenes', async ({ errantry, app }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Make a 4-bar transition that carries the scene called "Verse" into the scene called "Drop" — a musical bridge between the two.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(create_transition_scene|create-transition)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(`${VERSE_TO_DROP_SQL} AND t.length_bars = 4`, [app.projectId]);
});

test('agent lists the transitions and reports their endpoints', async ({
  errantry,
  app,
  seed,
}) => {
  await seedRun(seed, 'create_transition_scene', { fromScene: 'Verse', toScene: 'Drop' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRowCount(
    "SELECT id FROM loop_sections WHERE scene_type = 'transition' AND project_id = ?",
    1,
    [app.projectId],
  );

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'What transitions exist in this project? For each one, tell me which scene it starts from and which scene it lands on.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // scene_get_all rows carry sceneType/transitionFromSceneId; sas_inspect_scene
  // returns the transition block. Either read path is a pass.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(scene_get_all|sas_inspect|scene\\s+(list|get))' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains('Verse[\\s\\S]{0,80}Drop');
});

test('agent deletes a transition via scene_delete without touching its endpoints', async ({
  errantry,
  app,
  seed,
}) => {
  await seedRun(seed, 'create_transition_scene', { fromScene: 'Verse', toScene: 'Drop' });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Get rid of the transition between "Verse" and "Drop" — I don\'t want it anymore. Keep the "Verse" and "Drop" scenes themselves.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // A transition is deleted like any scene — the legibility bit is discovering
  // that scene_delete IS the delete path (no transition-specific tool exists).
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(scene_delete|scene\\s+delete)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRowCount(
    "SELECT id FROM loop_sections WHERE scene_type = 'transition' AND project_id = ?",
    0,
    [app.projectId],
  );
  // The bridged endpoint scenes MUST survive the delete.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRowCount(
    "SELECT id FROM loop_sections WHERE scene_type = 'scene' AND display_name IN ('Verse', 'Drop') AND project_id = ?",
    2,
    [app.projectId],
  );
});

test('agent creates a 2-bar turnaround that leads a scene back into itself', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Make a 2-bar turnaround for "Drop" — a short fill that leads the Drop scene back into itself.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(create_transition_scene|create-transition)' });
  // Turnaround = fromScene == toScene; the 2-bar length proves the agent
  // found the barLength input (default is 4).
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    `SELECT t.id FROM loop_sections t
       JOIN loop_sections d ON d.id = t.transition_to_scene_id
      WHERE t.scene_type = 'transition'
        AND t.transition_from_scene_id = t.transition_to_scene_id
        AND t.length_bars = 2
        AND d.display_name = 'Drop'
        AND t.project_id = ?`,
    [app.projectId],
  );
});
