import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { expect, test } from './fixtures/electron-fixture';
import { exerciseArrangementEditor, exerciseArrangerRow } from '../flows/arranger-flow';
import { expectProjectTitle, projectCommand } from '../flows/project-menu';
import { expectMissingSceneRefusal } from '../flows/freeze-batch';
import { isolated } from './isolated-profile';

type Studio = Window & { electronAPI: {
  binding: {
    newProject(): Promise<{ success: boolean; projectId?: string }>;
    getState(): Promise<{ boundProject?: { projectId: string; projectName: string; kind: string } }>;
  };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { id: string; scenes: { id: string }[] } }>;
    createScene(name: string): Promise<{ success: boolean; id: string }>;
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

  test('export the project as one file from the menu; it stays open where it was', async ({ page, electronApp }, info) => {
    const root = await mkdtemp(info.outputPath('one-file-'));
    const file = path.join(root, 'Night Train.sasproject.zip');
    const bound = () => page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject?.projectId);
    const before = await bound();
    await electronApp.evaluate(({ dialog }, filePath) => {
      const original = dialog.showSaveDialog;
      dialog.showSaveDialog = async () => {
        dialog.showSaveDialog = original;
        return { canceled: false, filePath };
      };
    }, file);
    await projectCommand(page, 'Export as One File...');
    // The name appears only when the file is whole, and the scratch beside it is gone then or soon after.
    await expect.poll(() => readdir(root)).toEqual([path.basename(file)]);
    const bytes = (await readFile(file)).toString('latin1');
    expect(bytes.startsWith('PK')).toBe(true);
    expect(bytes).toContain('Night Train.sasproject/manifest.json');
    expect(await bound()).toBe(before);
  });

  test('fold and reopen the Arranger and return transport focus to Compose', async ({ page }) => {
    await exerciseArrangerRow(page);
  });

  test('arrange two scenes and undo and redo a compound edit', async ({ page }) => {
    const { id, scenes } = await page.evaluate(async () => {
      const { projectBinding } = (window as unknown as Studio).electronAPI;
      const { project } = await projectBinding.getCurrentProject();
      const second = await projectBinding.createScene('Chorus');
      if (!second.success || !second.id) throw Error('Failed to create Chorus');
      return { id: project.id, scenes: [...project.scenes.map(s => s.id), second.id] };
    });
    expect(scenes).toHaveLength(2);
    await exerciseArrangementEditor(page, id, scenes);
  });

  test('freeze refuses a missing scene without changing existing counts', async ({ page }) => {
    await expectMissingSceneRefusal(page);
  });
});
