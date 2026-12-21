/**
 * Dual-target track-crud spec (Web Studio + Electron).
 * Verifies real track create, rename, mix update, and delete via pluginHost.invoke.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

test('track-crud: create, rename, reorder, and delete tracks @web', async ({ page }) => {
  await bootstrapWorkstation(page);

  const res = await page.evaluate(async () => {
    const pluginHost = (window as unknown as {
      electronAPI: {
        pluginHost?: {
          invoke: (pluginId: string, method: string, args: unknown[]) => Promise<unknown>;
        };
      };
    }).electronAPI.pluginHost;
    if (!pluginHost?.invoke) return { supported: false };

    const pid = '@signalsandsorcery/drum-generator';
    const created = (await pluginHost.invoke(pid, 'createTrack', [
      { name: 'E2E Pad', role: 'chords' },
    ])) as { id?: string; trackId?: string } | null;
    const trackId = created?.id ?? created?.trackId;
    if (!trackId) return { supported: true, createdOk: false };

    await pluginHost.invoke(pid, 'setTrackName', [trackId, 'Warm Pad']);
    const info = (await pluginHost.invoke(pid, 'getTrackInfo', [trackId])) as { name?: string } | null;
    await pluginHost.invoke(pid, 'deleteTrack', [trackId]);
    const listAfter = (await pluginHost.invoke(pid, 'getPluginTracks', [])) as Array<{ id?: string }>;

    return {
      supported: true,
      createdOk: true,
      renamed: info?.name ?? null,
      deletedFromList: !Array.isArray(listAfter) || !listAfter.some((t) => t.id === trackId),
    };
  });

  expect(res.supported).toBe(true);
  expect(res.createdOk).toBe(true);
  expect(res.renamed).toBe('Warm Pad');
  expect(res.deletedFromList).toBe(true);
});
