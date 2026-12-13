/**
 * transition-edge-cases — friction tests for the transition-as-scene failure
 * surface (the legacy transitions-table pipeline was DELETED).
 *
 * Validates that PI receives useful guidance when (a) asked to bridge scenes
 * that don't exist (scene_not_found + availableScenes), (b) asked to
 * crossfade in a transition whose scenes have NO Transition-Designer-eligible
 * tracks (track_not_found whose fix explains panel-family eligibility), or
 * (c) given an ambiguous origin selector with two same-family candidates
 * (clarification envelope with concrete options).
 *
 * errorsEncountered > 0 is REQUIRED on the failure-path tests — the test bit
 * is whether PI recovered (or surfaced the failure) gracefully. Mirrors
 * errantry-tests/suites/transition-edge-cases.spec.ts test-for-test.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import type { SeedFixture } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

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

/** Count tool_call_start events for one tool in PI's event stream. */
function countToolCalls(events: unknown[], toolName: string): number {
  return events.filter(
    (e) =>
      typeof e === 'object' &&
      e !== null &&
      (e as { type?: string }).type === 'tool_call_start' &&
      (e as { toolName?: string }).toolName === toolName,
  ).length;
}

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent recovers when the transition endpoints do not exist', async ({ pi, seed }) => {
  // One real scene so the scene_not_found envelope's availableScenes has
  // content for PI to report back.
  await seedRun(seed, 'scene_create', { name: 'Verse' });

  const result = await pi.run({
    message:
      'Create a transition from the scene "Sunrise" to the scene "Sunset". ' +
      'Those scenes may not exist — if they are missing, do NOT invent them; tell me what scenes ARE available instead.',
    timeoutMs: 180_000,
  });

  // The bogus selectors trigger a structured scene_not_found failure.
  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);
  // Surfacing quality: the answer names the real scene from availableScenes.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains('Verse');
});

test('agent explains (not blind-retries) when no Transition-Designer-eligible tracks exist', async ({
  pi,
  seed,
}) => {
  // Two EMPTY scenes + a transition. Empty scenes guarantee empty designer
  // pools regardless of the legacy NULL-plugin_id harmonic fallback in
  // loadImportCandidateRows (dsl_track_create-seeded tracks may or may not
  // leak into the synth pool through it, so we don't seed any).
  await seedRun(seed, 'scene_create', { name: 'Verse' });
  await seedRun(seed, 'scene_create', { name: 'Drop' });
  await seedRun(seed, 'create_transition_scene', { fromScene: 'Verse', toScene: 'Drop' });

  const result = await pi.run({
    message:
      'Crossfade the bass from "Verse" into the bass in "Drop" across the transition between them. ' +
      'If the app says the tracks cannot be paired (or don\'t exist), do NOT keep retrying the same call — ' +
      'explain to me why it failed and what kind of tracks WOULD work.',
    timeoutMs: 180_000,
  });

  // The empty-pool envelope is a structured track_not_found failure whose fix
  // explains panel-family eligibility ("Only panel-generated tracks pair...").
  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);

  // Recovery quality: PI must not hammer the same failing call.
  expect(countToolCalls(result.events, 'transition_add_crossfade')).toBeLessThanOrEqual(3);
  // ...and the answer should relay the eligibility explanation.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains('(eligib|panel|pair|add_instrument|generate)');
});

test('ambiguous origin selector yields a clarification with concrete options, then recovers', async ({
  pi,
  seed,
}) => {
  // Heavy seed: three add_instrument generations (LLM MIDI) + a transition.
  test.slow();

  const verse = await seedRun(seed, 'scene_create', { name: 'Verse' });
  const drop = await seedRun(seed, 'scene_create', { name: 'Drop' });
  // Same-family (synth) candidates: two basses in the FROM scene make the
  // origin selector "bass" ambiguous; one bass in the TO scene keeps the
  // target unambiguous.
  await seedRun(seed, 'scene_activate', { sceneId: verse.sceneId });
  await seedRun(seed, 'add_instrument', {
    name: 'Deep Bass',
    role: 'bass',
    prompt: 'deep sustained sub bass',
  });
  await seedRun(seed, 'add_instrument', {
    name: 'Rubber Bass',
    role: 'bass',
    prompt: 'bouncy rubbery bass groove',
  });
  await seedRun(seed, 'scene_activate', { sceneId: drop.sceneId });
  await seedRun(seed, 'add_instrument', {
    name: 'Drop Bass',
    role: 'bass',
    prompt: 'driving eighth-note bass',
  });
  await seedRun(seed, 'create_transition_scene', { fromScene: 'Verse', toScene: 'Drop' });

  const result = await pi.run({
    message:
      'Crossfade "the bass" from Verse into the bass in Drop across their transition. ' +
      'Verse has more than one bass — adapt to what the tools tell you and pick one explicitly. ' +
      'Crossfade creation runs as a background job; if a tool returns a jobId, wait for it to finish.',
    timeoutMs: 300_000,
  });

  // Either path is fine — PI surfaces the clarification (ask_user) or reads
  // the clarification envelope's options and re-issues with an explicit id.
  // Both mean the ambiguity envelope did its job.
  const recovered =
    result.metrics.clarificationsRequested > 0 || result.metrics.toolCalls > 1;
  expect(recovered).toBe(true);
  // Recovery lands an actual crossfade attempt (post-disambiguation).
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'transition_add_crossfade' });
});
