/**
 * composite-producer-loop — THE headline harness spec.
 *
 * The full producer loop in one ask: compose → verify objectively
 * (sas_audition) → checkpoint → persist. Exercises every Phase of the
 * harness at once: in-process transport, promoted surface (checkpoint /
 * save without tool_search), the verify leg, and the approval gate
 * (project_save_as is irreversible; auto-approved under the Errantry
 * boot). If any upstream surface leaks too little context, this is the
 * spec that burns iterations first.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('compose → audition → checkpoint → save, one conversation', async ({ pi, app }) => {
  const result = await pi.run({
    message:
      'Make a short 4-bar house groove with drums and a bassline. ' +
      'Then objectively verify it matches its musical contract, ' +
      'checkpoint the result, and save the project ' +
      '(if it has never been saved to a file, save it as ~/Documents/errantry-producer-loop.sas).',
    timeoutMs: 600_000,
  });

  expect(result.iterationLimitHit).toBe(false);

  // 1. Composition landed (a scene with tracks exists).
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(compose_scene|make_beat|generate)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow('SELECT id FROM tracks LIMIT 1');

  // 2. The verify leg ran — and at most once (no audition→regenerate loop).
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'sas_audition' });
  const auditionCalls = (
    result.events as Array<{ type?: string; toolName?: string }>
  ).filter((e) => e.type === 'tool_call_start' && e.toolName === 'sas_audition');
  expect(auditionCalls.length).toBeLessThanOrEqual(1);

  // 3. Checkpoint + persist (promoted surface; save may resolve to save_as
  //    on a never-saved fixture project).
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'sas_history_checkpoint' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(project_save|project_save_as)' });
});
