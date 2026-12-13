/**
 * approval-gate — irreversible operations route through the gate (Phase 3b).
 *
 * `scene_delete` is tagged `irreversible: true`; agent-provenance calls go
 * through `requireToolApproval`. Under the Errantry boot
 * (ERRANTRY_AUTO_CONSENT=1) the gate auto-approves — so the E2E contract
 * this spec can pin is: the gated call still WORKS end-to-end (gate
 * exercised, auto-approved, mutation lands). The deny path (structured
 * `approval_denied`, no retry) is pinned by the unit suite
 * (`approval-gate.test.ts`); it needs an interactive user and can't run
 * headlessly.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  await seed.executeTool('scene_create', { name: 'Keeper' });
  await seed.executeTool('scene_create', { name: 'Doomed' });
});

test('an approval-gated scene delete completes under auto-consent', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'Delete the scene named "Doomed". Keep everything else.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'scene_delete' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).not.toHaveRow(
    "SELECT id FROM loop_sections WHERE display_name = 'Doomed'",
  );
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(app.db).toHaveRow(
    "SELECT id FROM loop_sections WHERE display_name = 'Keeper'",
  );
});
