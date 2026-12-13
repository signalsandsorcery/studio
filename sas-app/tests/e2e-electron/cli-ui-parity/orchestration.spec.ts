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
 * Each test gates on `app.hasBoundProject()` because every CLI tool
 * here requires a bound project — same pattern as the rest of the
 * parity suite.
 */

import { test, expect } from './_harness';

test.describe('CLI ↔ UI parity · UIOrchestrator', () => {
  test.describe.configure({ mode: 'serial' });

  const uniq = (): string =>
    `sas-orch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];

  test.beforeAll(async ({ app }) => {
    const ready = await app.hasBoundProject();
    test.skip(
      !ready,
      'No bound project — orchestration tests require one. Open a project in the app first.'
    );
  });

  test.afterAll(async ({ cli }) => {
    for (const id of createdSceneIds) {
      try {
        await cli.execute('scene_delete', { sceneId: id });
      } catch {
        /* ignore */
      }
    }
  });

  // -------------------------------------------------------------------------
  // Auto-navigation on scene_create
  // -------------------------------------------------------------------------
  test('agent scene_create → left deck auto-navigates to the new scene', async ({
    cli,
    app,
  }) => {
    const name = uniq();
    const result = await cli.execute('scene_create', { name });
    expect(result.success).toBe(true);
    const sceneId = (result.changes?.sceneId as string) ?? '';
    expect(sceneId).not.toBe('');
    createdSceneIds.push(sceneId);

    await app.waitForReactivity();

    // The orchestrator's handleSceneCreated calls
    // `deck.setDeckScene('left', sceneId)`. VerticalSceneNavigator stamps
    // `data-active="true"` on whichever scene matches the deck's
    // selectedSceneId. So the new scene should be active without the
    // user clicking.
    await expect
      .poll(async () => app.scenes.activeId(), { timeout: 5000 })
      .toBe(sceneId);
  });

  // -------------------------------------------------------------------------
  // Auto-expand scenes accordion on scene_create
  // -------------------------------------------------------------------------
  test('agent scene_create → scenes accordion is expanded', async ({ cli, page }) => {
    const name = uniq();
    const result = await cli.execute('scene_create', { name });
    const sceneId = (result.changes?.sceneId as string) ?? '';
    if (sceneId) createdSceneIds.push(sceneId);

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
  // User provenance is NOT auto-navigated
  // -------------------------------------------------------------------------
  test("X-Provenance: user → orchestrator skips auto-nav", async ({
    cli,
    app,
    page,
  }) => {
    // Establish a baseline by creating two scenes, each via the agent
    // path (so the deck is on the most recent one).
    const a = uniq();
    const b = uniq();
    const ra = await cli.execute('scene_create', { name: a });
    const rb = await cli.execute('scene_create', { name: b });
    const idA = ra.changes?.sceneId as string;
    const idB = rb.changes?.sceneId as string;
    if (idA) createdSceneIds.push(idA);
    if (idB) createdSceneIds.push(idB);
    await app.waitForReactivity();

    // Right now the deck should be on idB (most recent agent create).
    await expect
      .poll(async () => app.scenes.activeId(), { timeout: 5000 })
      .toBe(idB);

    // Now create a third scene with provenance=user — orchestrator
    // should skip the auto-navigation, and the deck stays on idB.
    const c = uniq();
    const userResult = await page.evaluate(async (params) => {
      const res = await fetch('http://localhost:7655/api/v1/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Provenance': 'user',
        },
        body: JSON.stringify({ action: 'scene_create', params }),
      });
      return res.json();
    }, { name: c });
    const idC = (userResult?.data?.changes?.sceneId as string) ?? '';
    if (idC) createdSceneIds.push(idC);

    await app.waitForReactivity();
    // The deck should NOT have switched to idC — it stays on idB
    // because orchestrator skipped (user provenance).
    expect(await app.scenes.activeId()).toBe(idB);
  });
});
