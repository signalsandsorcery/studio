/**
 * Dual-target scene-crud spec (Web Studio + Electron).
 * Verifies real scene create, rename, duplicate, and delete via window.electronAPI.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

test('scene-crud: create, rename, duplicate, and delete scenes @web', async ({ page }) => {
  await bootstrapWorkstation(page);

  const res = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        projectBinding: {
          createScene?: (name?: string, color?: string) => Promise<{ success?: boolean; sceneId?: string }>;
          setSceneName?: (sceneId: string, name: string) => Promise<{ success?: boolean }>;
          duplicateScene?: (sceneId: string, newSceneId?: string) => Promise<{ success?: boolean; sceneId?: string }>;
          deleteScene?: (sceneId: string) => Promise<{ success?: boolean }>;
        };
        loopProject?: {
          updateSceneDisplayName?: (sceneId: string, displayName: string | null) => Promise<{ success?: boolean }>;
        };
        engineState?: {
          getState: () => Promise<{ scenes: Array<{ id: string; name?: string }> }>;
        };
      };
    }).electronAPI;

    const pb = api.projectBinding;
    const renameFn = api.loopProject?.updateSceneDisplayName ?? pb?.setSceneName;
    if (!pb?.createScene || !renameFn || !pb?.duplicateScene || !pb?.deleteScene) {
      return { supported: false };
    }

    const created = await pb.createScene('Verse');
    const createdId = created?.sceneId;
    if (!createdId) return { supported: true, createdOk: false };

    const renamed = await renameFn(createdId, 'Build');
    const dup = await pb.duplicateScene(createdId);
    const dupId = dup?.sceneId;

    const beforeDel = (await api.engineState?.getState())?.scenes ?? [];
    const deleted = dupId ? await pb.deleteScene(dupId) : { success: false };
    const afterDel = (await api.engineState?.getState())?.scenes ?? [];

    return {
      supported: true,
      createdOk: Boolean(created?.success),
      renamedOk: Boolean(renamed?.success),
      dupOk: Boolean(dup?.success && dupId),
      deletedOk: Boolean(deleted?.success),
      hasRenamedBeforeDel: beforeDel.some((s) => s.id === createdId && s.name === 'Build'),
      dupGoneAfterDel: dupId ? !afterDel.some((s) => s.id === dupId) : false,
    };
  });

  expect(res.supported).toBe(true);
  expect(res.createdOk).toBe(true);
  expect(res.renamedOk).toBe(true);
  expect(res.dupOk).toBe(true);
  expect(res.deletedOk).toBe(true);
  expect(res.hasRenamedBeforeDel).toBe(true);
  expect(res.dupGoneAfterDel).toBe(true);
});
