/**
 * composite-render-and-transition — drives the agent's "render scene to
 * loop-b" workflow against whatever project is currently bound in the
 * running app, so the user can visually observe the loop-b card flip on
 * in the Performance Stack.
 *
 * NAMING NOTE: despite the historical name, this spec pins ONLY the
 * render → loop-b flow (`render_to_performance`). Transition coverage moved
 * to composite-transition.spec.ts / transition-crud.spec.ts when the legacy
 * transition pipeline was deleted (transitions are scenes now, built via
 * create_transition_scene + transition_add_crossfade/_fade).
 *
 * Intentionally NO `app.bindFixture()` — we want to operate on the user's
 * live project, not the (currently-broken) Errantry blank-project fixture.
 *
 * The assertion that matters: at least one `bash` invocation whose command
 * line mentions `render_to_performance` returned ok=true (exit 0). That's
 * the signal that the workflow completed end-to-end: render → load to
 * loop-b → BPM sync → mute original → play.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

interface TraceLite {
  call?: { tool?: string; args?: { command?: string } };
  result?: { ok?: boolean; stdout?: string; stderr?: string; exitCode?: number | null };
}

test('agent renders a scene to loop-b in the currently-bound project', async ({
  errantry,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Create a 4-bar techno scene with kicks and bass, then render it to loop-b.',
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

  const renderCalls = invocations.filter((inv) =>
    /render_to_performance|render\s+performance/.test(inv.call?.args?.command ?? ''),
  );
  const successfulRenders = renderCalls.filter((inv) => inv.result?.ok === true);

  console.log(
    '[diag] render commands found:',
    renderCalls.length,
    'succeeded:',
    successfulRenders.length,
  );
  if (successfulRenders[0]) {
    const stdout = (successfulRenders[0].result?.stdout ?? '').slice(0, 600);
    console.log('[diag] first successful render stdout:\n', stdout);
  } else if (renderCalls[0]) {
    const stderr = (renderCalls[0].result?.stderr ?? '').slice(0, 600);
    console.log('[diag] first render stderr (FAILURE):\n', stderr);
  }

  expect(renderCalls.length).toBeGreaterThan(0);
  expect(successfulRenders.length).toBeGreaterThan(0);
});
