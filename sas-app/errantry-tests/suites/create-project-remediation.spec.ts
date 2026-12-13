/**
 * create-project-remediation — isolates the "no project bound → call
 * create_project → retry" remediation chain.
 *
 * The agent is asked to create a scene. If no project is bound, the agent
 * should hit the new no_project_bound remediation, follow it to
 * `create_project`, then retry `scene_create`. If a project IS already
 * bound, the agent should just call scene_create directly. Either way the
 * scene should exist in the DB at the end.
 *
 * Intentionally NO `app.bindFixture()` — runs against whatever state the
 * app is in. Captures the full bash trace so we can see whether the
 * remediation hint was followed correctly.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

interface TraceLite {
  call?: { tool?: string; args?: { command?: string } };
  result?: { ok?: boolean; stdout?: string; stderr?: string; exitCode?: number | null };
}

test('agent resolves no-project-bound via create_project, then creates the scene', async ({
  errantry,
  app,
}) => {
  const SCENE_NAME = `iso-${Date.now()}`;

  const result = await errantry.run({
    surface: 'cli',
    goal: `Create a 4-bar scene named "${SCENE_NAME}". If you hit a "no project bound" error, follow the suggested remediation and retry until the scene exists.`,
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 20,
    model: 'gpt-4o-mini',
  });

  const invocations = (result.invocations ?? []) as TraceLite[];

  console.log('[diag] turns:', result.metrics?.turns, 'invocations:', invocations.length);
  invocations.forEach((inv, idx) => {
    const cmd = (inv.call?.args?.command ?? '').slice(0, 140);
    const ok = inv.result?.ok === true ? 'ok' : `FAIL(${inv.result?.exitCode ?? '?'})`;
    console.log(`[diag] #${idx + 1} ${ok}  $ ${cmd}`);
  });

  const createProjectCalls = invocations.filter((inv) =>
    /create_project/.test(inv.call?.args?.command ?? ''),
  );
  const successfulCreateProject = createProjectCalls.filter((inv) => inv.result?.ok === true);
  const sceneCreateCalls = invocations.filter((inv) =>
    /scene_create|scene\s+create|compose_scene/.test(inv.call?.args?.command ?? ''),
  );
  const successfulSceneCreate = sceneCreateCalls.filter((inv) => inv.result?.ok === true);

  console.log(
    '[diag] create_project: called',
    createProjectCalls.length,
    'succeeded',
    successfulCreateProject.length,
  );
  console.log(
    '[diag] scene_create: called',
    sceneCreateCalls.length,
    'succeeded',
    successfulSceneCreate.length,
  );

  if (createProjectCalls[0]) {
    console.log(
      '[diag] first create_project stdout (head 400):\n',
      (createProjectCalls[0].result?.stdout ?? '').slice(0, 400),
    );
  }
  if (sceneCreateCalls[0]) {
    console.log(
      '[diag] first scene_create stdout (head 400):\n',
      (sceneCreateCalls[0].result?.stdout ?? '').slice(0, 400),
    );
  }

  // Primary assertion: the scene the user asked for now exists in the DB.
  // This is end-to-end success — the remediation chain (whichever path the
  // agent took) reached its goal.
  // @ts-expect-error — custom matcher
  await expect(app.db).toHaveRow(
    `SELECT id FROM loop_sections WHERE name = '${SCENE_NAME}' LIMIT 1`,
  );

  // Secondary: at least one scene_create call should have succeeded.
  expect(successfulSceneCreate.length).toBeGreaterThan(0);
});
