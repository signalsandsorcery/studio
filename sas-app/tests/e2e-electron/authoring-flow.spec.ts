import { mkdtemp } from 'node:fs/promises';
import * as path from 'node:path';
import { expect, test } from './fixtures/electron-fixture';
import { exerciseArrangementEditor, exerciseArrangerRow } from '../flows/arranger-flow';
import { expectProjectTitle, projectCommand } from '../flows/project-menu';
import { expectMissingSceneRefusal } from '../flows/freeze-batch';

// Only the disposable native runner may launch this fixture. Its normal profile
// can be a real workstation. Never fall back to an already-bound project.
const env = process.env;
const ports = [env.SAS_API_PORT, env.SAS_AUDIO_ENGINE_PORT, env.SAS_NATIVE_MCP_PORT].map(Number);
const isolated = env.STUDIO_NATIVE_FLOWS === '1' && env.CI === 'true' &&
  env.E2E_TEST_MODE === 'true' && env.E2E_ISOLATED_DATA === 'true' &&
  env.SAS_REQUIRE_ISOLATED_HOME === '1' && env.SAS_ENGINE_DUMMY_DEVICE === '1' &&
  env.SAS_TRIAL_NO_CORE_PLUGIN_SCAN === '1' && env.SAS_TRIAL_NO_CPP_PLUGIN_SCAN === '1' &&
  new Set(ports).size === 3 && ports.every(p => Number.isInteger(p) && p > 1024 && p < 65536 && p !== 9998);

type Studio = Window & { electronAPI: {
  binding: {
    newProject(): Promise<{ success: boolean; projectId?: string }>;
    getState(): Promise<{ boundProject?: { projectId: string; projectName: string; kind: string } }>;
  };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string; scenes: { id: string }[] } }>;
    createScene(name: string): Promise<{ success: boolean; sceneId: string }>;
  };
} };

test.describe('Core authoring in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native CI runner required');

  test.beforeEach(async ({ page }) => {
    const created = await page.evaluate(async () => {
      const { binding } = (window as unknown as Studio).electronAPI;
      if ((await binding.getState()).boundProject) throw Error('Expected a blank test profile');
      return binding.newProject();
    });
    expect(created.success).toBe(true);
    expect(created.projectId).toBeTruthy();
    await page.reload();
    await expect.poll(() => page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject,
    )).toMatchObject({ kind: 'core', projectId: created.projectId });
  });

  test('rename a project via Save As and verify the new binding after reload', async ({ page, electronApp }, info) => {
    const root = await mkdtemp(info.outputPath('new-copy-'));
    const name = 'Night Train';
    const before = await page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject);
    // Substitute the OS picker only. The real IPC and Core persist the copy.
    await electronApp.evaluate(({ dialog }, filePath) => {
      const original = dialog.showSaveDialog;
      dialog.showSaveDialog = async () => {
        dialog.showSaveDialog = original;
        return { canceled: false, filePath };
      };
    }, path.join(root, name + '.sasproject'));
    await projectCommand(page, 'Save As...');
    await expect.poll(() => page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject?.projectName,
    )).toBe(name);
    await expectProjectTitle(page, name);
    await page.reload();
    await expectProjectTitle(page, name);
    const after = await page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject);
    expect(after?.projectId).toBeTruthy();
    expect(after?.projectId).not.toBe(before?.projectId);
  });

  test('fold and reopen the Arranger and return transport focus to Compose', async ({ page }) => {
    await exerciseArrangerRow(page);
  });

  test('arrange two scenes and undo and redo a compound edit', async ({ page }) => {
    const { id, scenes } = await page.evaluate(async () => {
      const { projectBinding } = (window as unknown as Studio).electronAPI;
      const { project } = await projectBinding.getCurrentProject();
      const second = await projectBinding.createScene('Chorus');
      if (!second.success || !second.sceneId) throw Error('Failed to create Chorus');
      return { id: project.id, scenes: [...project.scenes.map(s => s.id), second.sceneId] };
    });
    expect(scenes).toHaveLength(2);
    await exerciseArrangementEditor(page, id, scenes);
  });

  test('freeze refuses a missing scene without changing existing counts', async ({ page }) => {
    await expectMissingSceneRefusal(page);
  });
});
