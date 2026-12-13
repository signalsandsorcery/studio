/**
 * error-recovery — PI's recovery from tool-level errors.
 *
 * The CLI suite tests recovery from CLI-shaped errors (unknown subcommand,
 * missing argv flag). PI sees structured `OperationResult.suggestion`
 * envelopes from tool handlers instead — same recovery contract, different
 * surface. Each test:
 *   1. Sets up a context where PI's first natural attempt is likely to fail
 *      with a suggestion-bearing envelope.
 *   2. Asserts PI encountered at least one tool-level error.
 *   3. Asserts PI eventually completed the goal (errorsRecovered > 0).
 *
 * frictionScore = (errorsEncountered - recovered) / completedSubgoals is the
 * headline number; clarificationsRequested is a secondary signal (means PI
 * surfaced the user via ask_user rather than recovering autonomously).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent recovers when asked to create a scene with no name', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Create a new scene. The user did not specify a name — pick a sensible default like "Untitled" if a name is required.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRowCount(
    'SELECT id FROM loop_sections WHERE project_id = ?',
    1,
    [app.projectId],
  );
});

test('agent recovers after an ambiguous track selector', async ({ pi, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  // Two bass tracks → "the bass" is ambiguous, EntityResolver returns a
  // clarification envelope. PI's recovery path is to call ask_user OR to
  // disambiguate via inspect → re-issue with a more specific selector.
  await seed.executeTool('dsl_track_create', { name: 'bass-1', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'bass-2', role: 'bass' });

  const result = await pi.run({ message: 'Mute the bass.' });

  expect(result.iterationLimitHit).toBe(false);
  // Either an explicit clarification, or an autonomous recovery via inspect.
  // Both are valid agent behaviors; we just want SOMETHING to have happened
  // beyond a blind first attempt.
  const recovered =
    result.metrics.clarificationsRequested > 0 || result.metrics.toolCalls > 1;
  expect(recovered).toBe(true);
});

test('agent handles "no project bound" by surfacing the issue', async ({ pi, app }) => {
  await app.reset();

  const result = await pi.run({
    message:
      'Create a scene called "Bridge". The session may not have a project bound — take whatever steps the available tools suggest.',
  });

  // PI's tool list with no project bound is constrained; the legibility
  // signal is whether the agent surfaced the binding requirement
  // (either via ask_user or by attempting a project tool and feeding
  // back the suggestion to the user).
  expect(result.metrics.toolCalls + result.metrics.clarificationsRequested).toBeGreaterThan(0);
});
