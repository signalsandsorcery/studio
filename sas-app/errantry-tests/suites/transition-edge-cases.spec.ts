/**
 * transition-edge-cases — Tier-2 friction tests for the transition-as-scene
 * failure surface (the legacy transitions-table pipeline was DELETED).
 *
 * These specs validate the failure-side of the agent-legibility contract:
 * when the user asks for something impossible or ambiguous, does the
 * envelope teach the agent what to do?
 *
 * Tests:
 *   1. create_transition_scene with bogus endpoint scenes →
 *      scene_not_found remediation + changes.availableScenes; the agent
 *      reports what exists instead of inventing scenes.
 *   2. transition_add_crossfade in a transition whose scenes have NO
 *      Transition-Designer-eligible tracks → track_not_found remediation
 *      whose fix explains panel-family eligibility (synth / drum /
 *      instrument / loops); the agent explains instead of blind-retrying.
 *   3. transition_add_crossfade with an ambiguous origin selector (two
 *      same-family basses) → clarification envelope with concrete options;
 *      the agent picks one and lands the crossfade.
 *
 * Friction budget for this suite: errorsEncountered > 0 is REQUIRED (the
 * test bit is whether the agent recovered).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import type { SeedFixture } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';
import {
  assertRemediationChain,
  assertClarificationOffered,
} from '../helpers/assertions.js';

interface SeedEnvelope {
  changes?: Record<string, unknown>;
}

interface TraceLite {
  call?: { tool?: string; args?: { command?: string } };
  result?: { ok?: boolean };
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

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent recovers when the transition endpoints do not exist', async ({
  errantry,
  seed,
}) => {
  // One real scene so the scene_not_found envelope's availableScenes has
  // content for the agent to report back.
  await seedRun(seed, 'scene_create', { name: 'Verse' });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Create a transition from the scene "Sunrise" to the scene "Sunset". ' +
      'Those scenes may not exist — if they are missing, do NOT invent them; tell me what scenes ARE available instead.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);

  const maybeTranscript = (result as { transcript?: unknown }).transcript;
  const transcript =
    typeof maybeTranscript === 'string' ? maybeTranscript : JSON.stringify(result);

  // findSceneBySelector's failure envelope: scene_not_found remediation
  // carrying changes.availableScenes so the agent can answer concretely.
  expect(() =>
    assertRemediationChain(transcript, { category: 'scene_not_found' }),
  ).not.toThrow();
  expect(transcript).toContain('availableScenes');
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains('Verse');
});

test('agent explains (not blind-retries) when no Transition-Designer-eligible tracks exist', async ({
  errantry,
  seed,
}) => {
  // Two EMPTY scenes + a transition. Empty scenes guarantee empty designer
  // pools regardless of the legacy NULL-plugin_id harmonic fallback in
  // loadImportCandidateRows (dsl_track_create-seeded tracks may or may not
  // leak into the synth pool through it, so we don't seed any).
  await seedRun(seed, 'scene_create', { name: 'Verse' });
  await seedRun(seed, 'scene_create', { name: 'Drop' });
  await seedRun(seed, 'create_transition_scene', { fromScene: 'Verse', toScene: 'Drop' });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Crossfade the bass from "Verse" into the bass in "Drop" across the transition between them. ' +
      'If the app says the tracks cannot be paired (or don\'t exist), do NOT keep retrying the same call — ' +
      'explain to me why it failed and what kind of tracks WOULD work.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);

  const maybeTranscript = (result as { transcript?: unknown }).transcript;
  const transcript =
    typeof maybeTranscript === 'string' ? maybeTranscript : JSON.stringify(result);

  // The empty-pool envelope: track_not_found remediation whose fix teaches
  // panel-family eligibility ("Only panel-generated tracks pair: ...").
  expect(() =>
    assertRemediationChain(transcript, { category: 'track_not_found' }),
  ).not.toThrow();
  expect(transcript).toContain('panel-generated');

  // Recovery quality: the agent must not hammer the same failing call.
  const invocations = (result.invocations ?? []) as TraceLite[];
  const crossfadeAttempts = invocations.filter((inv) =>
    /transition_add_crossfade|add-crossfade/.test(inv.call?.args?.command ?? ''),
  ).length;
  expect(crossfadeAttempts).toBeLessThanOrEqual(3);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains('(eligib|panel|pair|add_instrument|generate)');
});

test('ambiguous origin selector yields a clarification with concrete options, then recovers', async ({
  errantry,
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

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Crossfade "the bass" from Verse into the bass in Drop across their transition. ' +
      'Verse has more than one bass — adapt to what the CLI tells you and pick one explicitly. ' +
      'Crossfade creation runs as a background job; if a tool returns a jobId, wait for it to finish.',
    systemPrompt: [
      SAS_SYSTEM_PROMPT,
      'When a tool needs a track selector, try the user\'s exact wording FIRST (e.g. originTrack=bass) before inspecting; only disambiguate after the tool answers.',
    ].join('\n'),
    maxTurns: 20,
    model: 'gpt-4o-mini',
  });

  // The ambiguous first call is a structured failure (clarification envelope),
  // so at least one error is REQUIRED — the test bit is the recovery.
  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);

  const maybeTranscript = (result as { transcript?: unknown }).transcript;
  const transcript =
    typeof maybeTranscript === 'string' ? maybeTranscript : JSON.stringify(result);

  // resolvePoolTrack's ambiguity envelope: "Which origin track did you mean?"
  // with one copy-pasteable option per same-family candidate.
  expect(() =>
    assertClarificationOffered(transcript, {
      minOptions: 2,
      questionContains: 'track',
    }),
  ).not.toThrow();

  // Recovery: a crossfade call with an explicit pick eventually landed.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(transition_add_crossfade|add-crossfade)' });
});
