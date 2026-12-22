/**
 * CLI ↔ UI parity: UIOrchestrator auto-navigation behaviors.
 *
 * The base parity specs assert that data is reflected in the UI after a
 * tool runs. This spec layers on top: after an AGENT/CLI command runs
 * (provenance != 'user'), the UI should pull itself along — switch
 * decks, expand accordions, show toasts — without the user clicking.
 *
 * Why a separate spec: the data-reflection tests pass even when the
 * user has to click to "see" the change. Orchestration is the UX layer
 * that makes the agent feel like a peer who hands you the next view,
 * not just one that mutates state behind your back.
 *
 * One thing it does not do: a created scene does not become the active
 * scene. Only an activation (or a click) moves the deck.
 */

import { test, expect } from './_harness';

test.describe('CLI ↔ UI parity · UIOrchestrator', () => {
  test.describe.configure({ mode: 'default' });

  const uniq = (): string =>
    `sas-orch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  // -------------------------------------------------------------------------
  // A created scene is announced, not activated
  // -------------------------------------------------------------------------
  test('agent scene_create → the scene is listed and announced; the active scene stays', async ({ cli, app, page }) => {
    const active = await app.scenes.activeId();
    expect(active).not.toBeNull();
    const name = uniq();
    const result = await cli.execute('scene_create', { name });
    expect(result.success).toBe(true);
    const sceneId = result.changes?.sceneId as string;

    await expect(app.scenes.byId(sceneId)).toBeVisible({ timeout: 5000 });
    await expect(app.scenes.byId(sceneId)).toContainText('4 bars');
    await expect(app.scenes.byId(sceneId)).not.toContainText('undefined');
    await expect(page.getByText('Scene created').first()).toBeVisible({ timeout: 5000 });
    await app.waitForReactivity();
    expect(await app.scenes.activeId()).toBe(active);

    expect((await cli.execute('scene_activate', { sceneId })).success).toBe(true);
    await expect.poll(() => app.scenes.activeId(), { timeout: 5000 }).toBe(sceneId);
  });

  // -------------------------------------------------------------------------
  // Auto-expand scenes accordion on scene_create
  // -------------------------------------------------------------------------
  test('agent scene_create → scenes accordion is expanded', async ({ cli, page }) => {
    const name = uniq();
    const result = await cli.execute('scene_create', { name });
    expect(result).toMatchObject({ success: true });
    const sceneId = (result.changes?.sceneId as string) ?? '';

    // The orchestrator dispatches `orchestrator:expand-section` which
    // LoopWorkstation listens for and calls `setExpanded('scenes', true)`.
    // AccordionSection sets `aria-expanded="true"` on its header.
    await expect
      .poll(
        async () =>
          page
            .locator('[data-testid="accordion-header-scenes"]')
            .first()
            .getAttribute('aria-expanded'),
        { timeout: 5000 }
      )
      .toBe('true');
  });

  // -------------------------------------------------------------------------
  // BPM change toast (no other UI surface for this — orchestrator only)
  // -------------------------------------------------------------------------
  test('agent dsl_set_tempo → BPM toast appears', async ({ cli, page }) => {
    const targetBpm = 128;
    const result = await cli.execute('dsl_set_tempo', { bpm: targetBpm });
    expect(result.success).toBe(true);

    // The orchestrator's bpm:changed handler calls window.toast.info(...)
    // which renders inside ToastContainer. We don't enforce a specific
    // testid because the toast component already has its own — we just
    // look for a visible element containing the BPM string.
    await expect(
      page.locator(`text=${targetBpm} BPM`).first()
    ).toBeVisible({ timeout: 5000 });
  });

  // -------------------------------------------------------------------------
  // The user's own scene is not announced back to them
  // -------------------------------------------------------------------------
  test('Add Scene → the scene is listed, with no announcement', async ({ app, page }) => {
    await expect(app.scenes.all()).toHaveCount(1);
    await page.getByRole('button', { name: 'Add Scene' }).first().click();
    await expect(app.scenes.all()).toHaveCount(2, { timeout: 5000 });
    await app.waitForReactivity();
    expect(await page.getByText('Scene created').count()).toBe(0);
  });
});
