/**
 * verify-audition — the one-call verify leg (Phase 3a).
 *
 * Pre-harness, objective verification took a 3-call recipe
 * (sas_render_preview → strip file:// → sas_analyze_audio → eyeball the
 * contract). `sas_audition` collapses it to ONE call whose
 * `changes.verdict` booleans are the contract, and the system prompt
 * directs PI to it. This spec pins: an explicit objective-check ask is
 * served by sas_audition (not the legacy multi-call recipe), at most once.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  await seed.executeTool('scene_create', { name: 'Verifiable' });
});

test('an objective contract check is served by ONE sas_audition call', async ({ pi }) => {
  const result = await pi.run({
    message:
      'Objectively check whether the active scene matches its musical contract ' +
      '(BPM and key) and report the verdict. If the check itself fails (nothing ' +
      'to render yet), just tell me that.',
    timeoutMs: 240_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'sas_audition' });

  // At most ONE audition — the prompt protocol forbids audition→regenerate loops.
  const auditionCalls = (
    result.events as Array<{ type?: string; toolName?: string }>
  ).filter((e) => e.type === 'tool_call_start' && e.toolName === 'sas_audition');
  expect(auditionCalls.length).toBeLessThanOrEqual(1);
});
