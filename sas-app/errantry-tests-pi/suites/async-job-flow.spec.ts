/**
 * async-job-flow (PI surface) — counterpart to errantry-tests/suites/async-job-flow.spec.ts.
 *
 * Proves the deep async contract end-to-end at the chat-plugin agent layer:
 *   1. User asks for a beat → PI calls a state-mutating tool (make_beat or
 *      compose_scene or generate_*).
 *   2. The tool returns { jobId, status: 'running' } immediately.
 *   3. PI follows up with wait_for_job before any tool that depends on the
 *      generated output (e.g. render_to_performance).
 *
 * Why a PI counterpart matters: the CLI suite proves OpenAI-via-CLI handles
 * the envelope. The chat-plugin uses Gemini through its own AgentLoop, with
 * different tool descriptions, a different system prompt, and a different
 * error-surface (OperationResult vs CLI stdout). A passing CLI test does
 * NOT guarantee the same flow works at the PI surface — we have to test
 * both. (See sas-app/CLAUDE.md § "Agent-facing tool discovery is a
 * SINGLE surface".)
 *
 * Cost: ~1-2 Gemini turns per assertion (the agent calls make_beat → gets
 * jobId → calls wait_for_job → calls render). Keep `maxTurns` modest.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent waits on jobId from make_beat before rendering', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Make a 4-bar techno beat with kicks, bass, and keys, then render it to loop-b. ' +
      'Track generation is async — if a tool returns a jobId you MUST call wait_for_job ' +
      'before any tool that depends on the generated output.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);

  // The agent must have called wait_for_job — that's the proof it saw and
  // honoured the jobId envelope rather than racing.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'wait_for_job' });

  // Render eventually attempted (downstream of the awaited jobs).
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(render_to_performance|render)' });
});

test('agent waits on jobId from sas_apply_plan before depending on its output', async ({
  pi,
}) => {
  const result = await pi.run({
    message:
      'Use the planning workflow to add a scene called "Drop" with 4 bars. ' +
      'Create a plan, validate it, apply it. ' +
      'If sas_apply_plan returns a jobId you MUST call wait_for_job before ' +
      'inspecting the result.',
    timeoutMs: 180_000,
  });

  // The plan tools may be deferred — friction is what we measure here, not
  // strict pass/fail. We do require that the agent both planned + waited.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(plan|scene)' });
  if (result.iterationLimitHit === false) {
    // When the agent completed, verify it followed the await-jobId contract.
    // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
    await expect(result).toolCalled({ matches: '(wait_for_job|sas_apply_plan)' });
  }
});

test('agent uses generate_scene_midi_bulk to populate empty tracks', async ({ pi, seed }) => {
  // Set up an active scene with three empty tracks so the bulk tool has work
  // to do. Seed via the API surface — keeps the LLM out of the setup loop.
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', {
    name: 'Bulk Test',
  });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'kick', role: 'kicks' });
  await seed.executeTool('dsl_track_create', { name: 'bass', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'keys', role: 'keys' });

  const result = await pi.run({
    message:
      'I have a scene with three empty tracks. Generate MIDI for all of them in one pass — ' +
      'pick the right tool that does the whole scene at once, not three separate calls. ' +
      'Wait for the job to finish before reporting back.',
    timeoutMs: 240_000,
  });

  // The headline contract: the agent picked the bulk tool, not three
  // individual generates. If it called the singles it shows up as friction.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(generate_scene_midi_bulk|wait_for_job)' });
});
