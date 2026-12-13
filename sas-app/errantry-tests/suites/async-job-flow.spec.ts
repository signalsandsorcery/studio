/**
 * async-job-flow — proves the deep async contract end-to-end.
 *
 * The chain we want the agent to follow:
 *   1. (if needed) sas run create_project -p name="..."
 *   2. sas run make_beat -p vibe="..."   → returns { jobId, status: 'running' }
 *   3. sas run wait_for_job -p jobId=...  → blocks until terminal
 *   4. sas render performance             → renders + plays on loop-b
 *
 * The previous race was: make_beat blocks the bash subprocess past the 30s
 * CLI timeout; bash gets killed; the API workflow keeps going; agent thinks
 * make_beat failed and tries to render against tracks with no MIDI yet,
 * which fails cryptically. With make_beat now returning a jobId immediately
 * and render_to_performance pre-checking for missing MIDI + surfacing the
 * running job, the agent has a clean wait-and-retry path.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

interface TraceLite {
  call?: { tool?: string; args?: { command?: string } };
  result?: { ok?: boolean; stdout?: string; stderr?: string; exitCode?: number | null };
}

test('agent uses jobId + wait_for_job to coordinate make_beat → render', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Make a 4-bar techno beat with kicks, bass, and keys, then render it to loop-b. ' +
      'If any tool returns a jobId, you MUST call wait_for_job before any tool that depends on its output. ' +
      'Track generation is async and may take 30-90 seconds.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 30,
    model: 'gpt-4o-mini',
  });

  const invocations = (result.invocations ?? []) as TraceLite[];

  console.log('[diag] turns:', result.metrics?.turns, 'invocations:', invocations.length);
  invocations.forEach((inv, idx) => {
    const cmd = (inv.call?.args?.command ?? '').slice(0, 140);
    const ok = inv.result?.ok === true ? 'ok' : `FAIL(${inv.result?.exitCode ?? '?'})`;
    console.log(`[diag] #${idx + 1} ${ok}  $ ${cmd}`);
  });

  const makeBeatCalls = invocations.filter((inv) =>
    /make_beat|make\s+beat/.test(inv.call?.args?.command ?? ''),
  );
  const waitForJobCalls = invocations.filter((inv) =>
    /wait_for_job/.test(inv.call?.args?.command ?? ''),
  );
  const renderPerfCalls = invocations.filter((inv) =>
    /render_to_performance|render\s+performance/.test(inv.call?.args?.command ?? ''),
  );
  const successfulRenders = renderPerfCalls.filter((inv) => inv.result?.ok === true);

  console.log(
    '[diag] make_beat:',
    makeBeatCalls.length,
    '| wait_for_job:',
    waitForJobCalls.length,
    '| render_performance:',
    renderPerfCalls.length,
    '| successful renders:',
    successfulRenders.length,
  );

  if (makeBeatCalls[0]) {
    console.log(
      '[diag] first make_beat stdout (head 400):\n',
      (makeBeatCalls[0].result?.stdout ?? '').slice(0, 400),
    );
  }
  if (waitForJobCalls[0]) {
    console.log(
      '[diag] first wait_for_job stdout (head 400):\n',
      (waitForJobCalls[0].result?.stdout ?? '').slice(0, 400),
    );
  }
  if (renderPerfCalls[0]) {
    const out = successfulRenders[0] ?? renderPerfCalls[0];
    console.log(
      `[diag] first render_performance ${out.result?.ok ? 'STDOUT' : 'STDERR'} (head 400):\n`,
      (out.result?.ok ? out.result.stdout : out.result?.stderr ?? '').slice(0, 400),
    );
  }

  // Primary contract assertions:
  // 1. The agent received and acted on a jobId.
  expect(makeBeatCalls.length).toBeGreaterThan(0);
  expect(waitForJobCalls.length).toBeGreaterThan(0);

  // 2. render_to_performance was eventually attempted.
  expect(renderPerfCalls.length).toBeGreaterThan(0);

  // 3. A loop-b assignment exists in the DB (visual confirmation in UI).
  // @ts-expect-error — custom matcher
  await expect(app.db).toHaveRow(
    `SELECT id FROM deck_clip_assignments WHERE deck_id = 'loop-b' ORDER BY created_at DESC LIMIT 1`,
  );
});

test('agent uses jobId + wait_for_job to coordinate sas_apply_plan', async ({
  errantry,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Using the typed-plan workflow, create a scene named "Drop" with 4 bars. ' +
      'Steps: 1) sas run create_project, 2) sas run sas_create_plan to build the plan, ' +
      '3) sas run sas_validate_plan, 4) sas run sas_apply_plan. ' +
      'If sas_apply_plan returns a jobId you MUST call wait_for_job before inspecting the result.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 25,
    model: 'gpt-4o-mini',
  });

  const invocations = (result.invocations ?? []) as TraceLite[];
  const applyCalls = invocations.filter((inv) =>
    /sas_apply_plan|apply\s+plan/.test(inv.call?.args?.command ?? ''),
  );
  const waitCalls = invocations.filter((inv) =>
    /wait_for_job/.test(inv.call?.args?.command ?? ''),
  );

  console.log(
    '[diag] sas_apply_plan:',
    applyCalls.length,
    '| wait_for_job:',
    waitCalls.length,
  );

  expect(applyCalls.length).toBeGreaterThan(0);
  // Apply runs async — the agent must wait. If it didn't, the apply tool's
  // jobId envelope was illegible and the contract is broken.
  expect(waitCalls.length).toBeGreaterThan(0);
});

test('agent uses generate_scene_midi_bulk + wait_for_job for whole-scene regenerate', async ({
  errantry,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'I want a fresh MIDI pass on every empty track in the active scene. ' +
      'First create a project and a scene with three empty tracks (kick, bass, keys). ' +
      'Then regenerate MIDI for the whole scene IN ONE CALL — pick a tool that operates ' +
      'on the entire scene, not three separate per-track generates. ' +
      'If the tool returns a jobId, call wait_for_job before reporting back.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 25,
    model: 'gpt-4o-mini',
  });

  const invocations = (result.invocations ?? []) as TraceLite[];
  const bulkCalls = invocations.filter((inv) =>
    /generate_scene_midi_bulk|scene-midi/.test(inv.call?.args?.command ?? ''),
  );
  const singleGenCalls = invocations.filter((inv) =>
    /dsl_generate_midi(?!_bulk)|dsl_generate_drums/.test(inv.call?.args?.command ?? ''),
  );

  console.log(
    '[diag] bulk:',
    bulkCalls.length,
    '| singles:',
    singleGenCalls.length,
  );

  // Headline contract: the agent picked the right granularity. Falling back
  // to three per-track generates would still produce MIDI, but it's friction
  // — the bulk tool exists exactly to compress that pattern.
  expect(bulkCalls.length).toBeGreaterThan(0);
});
