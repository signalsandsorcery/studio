/**
 * Dual-target Web Lab inspect spec (equivalent to errantry inspect.spec.ts).
 * Verifies DOM inspection of project/scene/track metadata via web-fixture.ts.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

test('inspect: project, scene, and track metadata visible in DOM @web', async ({ page }) => {
  const res = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        binding: {
          newProject: (args: { name: string }) => Promise<{ success?: boolean }>;
          getState: () => Promise<{ state?: string; boundProject?: { id?: string; name?: string } | null }>;
        };
      };
    }).electronAPI;
    await api.binding.newProject({ name: 'Inspect Metadata Project' });
    const st = await api.binding.getState();
    const upper = (document.body?.innerText || '').toUpperCase();
    return {
      boundState: st?.state ?? null,
      hasProjectId: Boolean(st?.boundProject?.id),
      hasScenes: upper.includes('SCENES'),
      hasDrums: upper.includes('DRUMS'),
      hasBass: upper.includes('BASS'),
      hasSynth: upper.includes('SYNTH'),
      hasLoops: upper.includes('LOOPS'),
    };
  });

  expect(res.boundState).toBe('BOUND_CONNECTED');
  expect(res.hasProjectId).toBe(true);
  expect(res.hasScenes).toBe(true);
  expect(res.hasDrums).toBe(true);
  expect(res.hasBass).toBe(true);
  expect(res.hasSynth).toBe(true);
  expect(res.hasLoops).toBe(true);
});
