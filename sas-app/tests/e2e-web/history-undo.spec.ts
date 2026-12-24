/**
 * Dual-target history/undo spec (Web Studio + Electron).
 * Verifies Undo/Redo controls are rendered and real tempo Undo/Redo round-trips cleanly.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { openNewProject } from './helpers/page-host';

test('history-undo: Undo/Redo controls present and project state round-trips @web', async ({ page }) => {
  await bootstrapWorkstation(page);

  const controls = await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button')).map((b) =>
      (b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || '').toUpperCase(),
    );
    return {
      hasUndo: buttons.some((t) => t.includes('UNDO')),
      hasRedo: buttons.some((t) => t.includes('REDO')),
    };
  });
  expect(controls.hasUndo, 'Undo button should be rendered').toBe(true);
  expect(controls.hasRedo, 'Redo button should be rendered').toBe(true);

  const rt = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        binding: {
          newProject: (args: { name: string }) => Promise<{ success?: boolean; project?: { id?: string } }>;
          getState: () => Promise<{ state?: string; boundProject?: { id?: string; name?: string } | null }>;
        };
        projectBinding: {
          saveTempo: (bpm: number) => Promise<{ success?: boolean }>;
        };
        engineState: {
          getState: () => Promise<{ transport: { bpm: number } }>;
        };
        undo: {
          canUndo: () => Promise<boolean>;
          canRedo: () => Promise<boolean>;
          undo: () => Promise<{ success?: boolean }>;
          redo: () => Promise<{ success?: boolean }>;
        };
      };
    }).electronAPI;

    const created = await api.binding.newProject({ name: 'Undo Roundtrip Project' });
    const st = await api.binding.getState();

    await api.projectBinding.saveTempo(142);
    const canUndoAfterEdit = await api.undo.canUndo();
    const u = await api.undo.undo();
    const canRedoAfterUndo = await api.undo.canRedo();
    const r = await api.undo.redo();
    const afterRedo = await api.engineState.getState();

    return {
      createdOk: Boolean(created?.success),
      boundState: st?.state ?? null,
      canUndoAfterEdit,
      undoOk: Boolean(u?.success),
      canRedoAfterUndo,
      redoOk: Boolean(r?.success),
      bpmAfterRedo: afterRedo?.transport?.bpm ?? null,
    };
  });
  expect(rt.createdOk).toBe(true);
  expect(rt.boundState).toBe('BOUND_CONNECTED');
  expect(rt.canUndoAfterEdit).toBe(true);
  expect(rt.undoOk).toBe(true);
  expect(rt.canRedoAfterUndo).toBe(true);
  expect(rt.redoOk).toBe(true);
  expect(rt.bpmAfterRedo).toBe(142);
});

test('history-undo: the grey Undo button and Undo in vain say that older steps are gone, only where some are @web', async ({ page }) => {
  test.setTimeout(90_000);
  await openNewProject(page, 'Short history');
  const undo = page.locator('button[aria-label^="Undo ("]');
  const key = async (): Promise<void> => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('ControlOrMeta+z');
  };
  await expect(undo).toBeDisabled();
  await expect(undo).toHaveAttribute('title', 'Nothing to undo.');
  await key();
  await page.waitForTimeout(500);
  await expect(page.getByText('Undo failed')).toHaveCount(0);

  const steps = await page.evaluate(async () => {
    const api = (window as unknown as { electronAPI: {
      projectBinding: { saveTempo: (bpm: number) => Promise<unknown> };
      undo: { undo: () => Promise<{ ok: boolean }> };
    } }).electronAPI;
    for (let n = 0; n < 55; n += 1) await api.projectBinding.saveTempo(90 + n);
    let back = 0;
    while (back < 100 && (await api.undo.undo()).ok) back += 1;
    return back;
  });
  expect(steps).toBe(50);
  await expect(undo).toBeDisabled();
  await expect(undo).toHaveAttribute('title', 'Nothing to undo. The older steps are no longer kept.');
  await key();
  await expect(page.getByText('The older steps are no longer kept.')).toBeVisible();

  await openNewProject(page, 'Another song');
  await expect(undo).toHaveAttribute('title', 'Nothing to undo.');
});
