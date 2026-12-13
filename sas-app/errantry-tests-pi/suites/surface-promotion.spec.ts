/**
 * surface-promotion — promoted project tools need no tool_search hop (5b).
 *
 * PROMOTED_PROJECT_TOOLS (get_job_status, deck_play, create_transition_scene,
 * project_save, …) ride the agent's DEFAULT declaration set. Pre-promotion
 * each of these cost a tool_search round-trip per producer-loop turn —
 * the single biggest friction line in the inaugural baseline. This spec
 * pins: a promoted-tool ask is answered by a DIRECT call, zero
 * tool_search hops.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

function toolSearchHops(result: { events: unknown[] }): number {
  return (result.events as Array<{ type?: string; toolName?: string }>).filter(
    (e) => e.type === 'tool_call_start' && e.toolName === 'tool_search',
  ).length;
}

test('job-status ask dispatches get_job_status directly (no tool_search)', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Check the status of job "job-00000000" and tell me what state it is in (it may not exist — just report what the tool says).',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'get_job_status' });
  expect(toolSearchHops(result)).toBe(0);
});

test('transition creation dispatches create_transition_scene directly (no tool_search)', async ({ pi }) => {
  // Same not-exists pattern as the job-status test above: the fixture has no
  // scenes named Alpha/Beta, so the promoted tool answers with a
  // scene_not_found envelope — the pin is the DIRECT dispatch, not success.
  // (list_transitions was deleted with the legacy pipeline; transitions are
  // scenes now, created via the promoted create_transition_scene.)
  const result = await pi.run({
    message:
      'Create a 4-bar transition from scene "Alpha" to scene "Beta". Those scenes may not exist — if the tool reports them missing, just tell me what it said.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'create_transition_scene' });
  expect(toolSearchHops(result)).toBe(0);
});
