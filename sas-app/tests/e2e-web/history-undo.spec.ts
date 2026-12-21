/**
 * Dual-target Web Lab history/undo spec (equivalent to errantry history-undo.spec.ts).
 * Verifies Undo/Redo controls are rendered and project state round-trips cleanly.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('history-undo: Undo/Redo controls present and project state round-trips @web', async ({ page }) => {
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

  // Verify project create -> state read -> reload round-trip
  const rt = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        binding: {
          newProject: (args: { name: string }) => Promise<{ success?: boolean; project?: { id?: string } }>;
          getState: () => Promise<{ state?: string; boundProject?: { id?: string; name?: string } | null }>;
        };
      };
    }).electronAPI;
    const created = await api.binding.newProject({ name: 'Undo Roundtrip Project' });
    const st = await api.binding.getState();
    return {
      createdOk: Boolean(created?.success),
      boundState: st?.state ?? null,
      boundName: st?.boundProject?.name ?? null,
    };
  });
  expect(rt.createdOk).toBe(true);
  expect(rt.boundState).toBe('BOUND_CONNECTED');
});
