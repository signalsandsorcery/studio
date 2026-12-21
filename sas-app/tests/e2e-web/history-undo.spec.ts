/**
 * Dual-target history/undo spec (Web Studio + Electron).
 * Verifies Undo/Redo controls are rendered and real tempo Undo/Redo round-trips cleanly.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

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
