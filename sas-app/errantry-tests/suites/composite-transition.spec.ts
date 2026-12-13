/**
 * composite-transition — agent builds a transition between two scenes AND
 * fills it with designer content (the headline transition-as-scene chain).
 *
 * A transition IS a scene (scene_type='transition'); its content is made by
 * the Transition Designer tools. The chain we want the agent to discover:
 *
 *   1. create_transition_scene(fromScene, toScene)  — visible by default
 *   2. transition_add_crossfade / transition_add_fade — DEFERRED tools
 *      (reached via tool_search), returning async-job envelopes
 *   3. wait_for_job — crossfade/fade jobs run 10-120s (LLM MIDI inpainting)
 *
 * If the create_transition_scene envelope's nextSteps / the designer tools'
 * descriptions don't make the two-scene inputs and the jobId contract
 * obvious, this scenario burns turns — exactly what we measure.
 *
 * Seeds put one same-family (synth) bass in each scene via add_instrument —
 * the designer pools only pair panel-generated tracks, and the crossfade
 * pairs same-family only.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import type { AppFixture, SeedFixture } from '../helpers/playwright-ext.js';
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

/**
 * Poll the DB until `sql` returns at least `minCount` rows or the deadline
 * passes. The crossfade/fade the agent kicks off is an async job — the agent
 * may (correctly) report success while the terminal write is still settling.
 */
async function waitForRowCount(
  db: AppFixture['db'],
  sql: string,
  args: unknown[],
  minCount: number,
  timeoutMs: number,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await db.dbQuery(sql, args);
    if (rows.length >= minCount || Date.now() >= deadline) return rows.length;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

/** Crossfade pairs persist one scene-scoped plugin_data meta per member layer. */
const CROSSFADE_META_SQL =
  "SELECT key FROM plugin_data WHERE scope = 'scene' AND project_id = ? AND key LIKE 'track:%:crossfade'";
/** Fades persist one scene-scoped plugin_data meta for the lone layer. */
const FADE_META_SQL =
  "SELECT key FROM plugin_data WHERE scope = 'scene' AND project_id = ? AND key LIKE 'track:%:fade'";

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  // One synth-family bass on each side (add_instrument = LLM MIDI gen, run as
  // seed jobs). dsl_track_create tracks would NOT be reliably pool-eligible.
  const verse = await seedRun(seed, 'scene_create', { name: 'Verse' });
  const drop = await seedRun(seed, 'scene_create', { name: 'Drop' });
  await seedRun(seed, 'scene_activate', { sceneId: verse.sceneId });
  await seedRun(seed, 'add_instrument', {
    name: 'Verse Bass',
    role: 'bass',
    prompt: 'deep sustained synth bass groove',
  });
  await seedRun(seed, 'scene_activate', { sceneId: drop.sceneId });
  await seedRun(seed, 'add_instrument', {
    name: 'Drop Bass',
    role: 'bass',
    prompt: 'driving eighth-note synth bass',
  });
});

test('agent creates a transition from Verse to Drop and crossfades the two basses', async ({
  errantry,
  app,
}) => {
  // Seeds (2 LLM generations) + agent chain + async crossfade job + DB poll
  // exceed the 5-minute default.
  test.slow();

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Build a transition from the scene "Verse" into the scene "Drop", then crossfade the Verse bass into the Drop bass across it. ' +
      'Crossfade creation runs as a background job — if a tool returns a jobId, wait for the job to finish before you report success.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 30,
    model: 'gpt-4o-mini',
  });

  // The three links of the chain, in tool-call evidence:
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(create_transition_scene|create-transition)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(transition_add_crossfade|add-crossfade)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(wait_for_job|get_job_status|job\\s+(wait|status))' });

  // The transition row persisted (id joins are the sanctioned exception to
  // project scoping).
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    `SELECT t.id FROM loop_sections t
       JOIN loop_sections f ON f.id = t.transition_from_scene_id
       JOIN loop_sections d ON d.id = t.transition_to_scene_id
      WHERE t.scene_type = 'transition'
        AND f.display_name = 'Verse'
        AND d.display_name = 'Drop'
        AND t.project_id = ?`,
    [app.projectId],
  );

  // One crossfade = TWO member metas (origin + target layer). Poll — the
  // async job may still be settling when the agent wraps up.
  const metaCount = await waitForRowCount(
    app.db,
    CROSSFADE_META_SQL,
    [app.projectId],
    2,
    90_000,
  );
  expect(metaCount).toBeGreaterThanOrEqual(2);

  // Friction signal — log it for A/B comparisons even when we don't enforce.
  console.log(
    `[composite-transition] turns=${result.metrics.turns} ` +
      `errors=${result.metrics.errorsEncountered} ` +
      `recovered=${result.metrics.errorsRecovered} ` +
      `friction=${result.metrics.frictionScore.toFixed(2)}`,
  );
});

test('agent creates a transition and fades out the unpaired pad', async ({
  errantry,
  app,
  seed,
}) => {
  // Seeds (3 LLM generations total) + agent chain + async fade job + DB poll.
  test.slow();

  // Orphan: a pad that exists ONLY in Verse — no same-family counterpart in
  // Drop, so the correct designer move is transition_add_fade (direction out),
  // NOT a crossfade. add_instrument targets the ACTIVE scene, so re-activate
  // Verse first (beforeEach left Drop active); its engine id comes from
  // scene_get_all since beforeEach locals aren't visible here.
  const sceneList = await seed.executeTool<SeedEnvelope>('scene_get_all');
  const sceneRows = (sceneList?.changes?.scenes ?? []) as Array<{
    id: string;
    displayName?: string;
  }>;
  const verseRow = sceneRows.find((s) => s.displayName === 'Verse');
  if (!verseRow) throw new Error('[seed] scene_get_all did not return the Verse scene');
  await seedRun(seed, 'scene_activate', { sceneId: verseRow.id });
  await seedRun(seed, 'add_instrument', {
    name: 'Dream Pad',
    role: 'pads',
    prompt: 'warm airy sustained pad',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a transition from "Verse" into "Drop", and fade out Verse\'s pad across it — the pad has no counterpart in Drop, so it should dissolve away during the transition. ' +
      'Fades run as background jobs; wait for the job to finish before you report success.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 26,
    model: 'gpt-4o-mini',
  });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(transition_add_fade|add-fade)' });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    "SELECT id FROM loop_sections WHERE scene_type = 'transition' AND project_id = ?",
    [app.projectId],
  );

  const fadeMetaCount = await waitForRowCount(app.db, FADE_META_SQL, [app.projectId], 1, 90_000);
  expect(fadeMetaCount).toBeGreaterThanOrEqual(1);

  console.log(
    `[composite-transition] turns=${result.metrics.turns} ` +
      `errors=${result.metrics.errorsEncountered} ` +
      `recovered=${result.metrics.errorsRecovered} ` +
      `friction=${result.metrics.frictionScore.toFixed(2)}`,
  );
});
