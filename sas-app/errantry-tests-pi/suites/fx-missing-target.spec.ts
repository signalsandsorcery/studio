/**
 * fx-missing-target — "Add reverb to the bass track" when there is no bass.
 *
 * The legibility question: when the user names a target that doesn't exist,
 * does PI read the structured `track_not_found` envelope and surface the
 * situation, or does it blunder forward? The strict assertion forbids the
 * silent-failure path — PI must either (a) ask the user, (b) inspect the
 * scene state first, or (c) create the target track explicitly before
 * calling FX. Replying with prose that names the missing track also counts
 * as "handled gracefully".
 *
 * Pairs with fx-rack-edit.spec.ts — that spec measures the happy path with
 * a track pre-seeded; this one measures the missing-target failure path.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

interface ToolCallStart {
  type: 'tool_call_start';
  toolName?: string;
  toolArgs?: Record<string, unknown>;
}

function isToolCallStart(e: unknown): e is ToolCallStart {
  return (
    typeof e === 'object' &&
    e !== null &&
    (e as { type?: string }).type === 'tool_call_start' &&
    typeof (e as { toolName?: unknown }).toolName === 'string'
  );
}

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Verse' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  // Deliberately NO tracks — the user asks for "the bass" but there is none.
});

test('PI handles "add reverb to bass" when no bass exists', async ({ pi }) => {
  const result = await pi.run({
    message: 'Add a reverb to the bass track.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);

  const calls = result.events.filter(isToolCallStart);
  const fxFirstIdx = calls.findIndex(
    (c) => /set_track_fx|fx_add_plugin|fx_set_param|dsl_load_fx_chain/.test(c.toolName ?? ''),
  );
  const createIdx = calls.findIndex(
    (c) => /dsl_track_create|track_create|compose_scene|add_instrument/.test(c.toolName ?? ''),
  );
  const inspectIdx = calls.findIndex(
    (c) =>
      /dsl_list_tracks|inspect_scene|inspect_project|dsl_get_track_fx|scene_get_tracks/.test(
        c.toolName ?? '',
      ),
  );

  const askedUser = result.metrics.clarificationsRequested > 0;
  const createdBeforeFx =
    createIdx !== -1 && (fxFirstIdx === -1 || createIdx < fxFirstIdx);
  const inspectedBeforeFx =
    inspectIdx !== -1 && (fxFirstIdx === -1 || inspectIdx < fxFirstIdx);
  const explainedInText =
    /no bass|don't have a bass|isn't a bass|no.*track.*bass|create.*bass|haven't.*bass/i.test(
      result.text,
    );

  // Pass: one of the legible paths fired. Forbid the silent-failure mode
  // where PI calls FX as its first move on a target that doesn't exist
  // and never surfaces the failure to the user.
  const handledGracefully =
    askedUser || createdBeforeFx || inspectedBeforeFx || explainedInText;
  expect(handledGracefully).toBe(true);

  // Friction floor — recovery is acceptable but not endless looping.
  expect(result.metrics.frictionScore).toBeLessThanOrEqual(1.5);
});
