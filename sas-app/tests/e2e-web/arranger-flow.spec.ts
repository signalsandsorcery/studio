import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';
import {
  arrangementView, exerciseArrangementEditor, exerciseArrangementPlayback, exerciseArrangerRow,
} from '../flows/arranger-flow';

type Studio = Window & {
  electronAPI: {
    binding: {
      newProject(opts: { name: string }): Promise<{ success: boolean; projectId: string }>;
      saveProject(id: string): Promise<{ success: boolean }>;
    };
    projectBinding: {
      getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string } }>;
      createScene(name: string): Promise<{ success: boolean; sceneId: string }>;
    };
    pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene: string): Promise<T> };
  };
};

test('Arranger row folds, reopens and transfers transport focus to Compose @web', async ({ webContext }) => {
  const page = await webContext.newPage();
  const errors = await launchStudio(page, { e2eTestMode: true });
  await exerciseArrangerRow(page);
  await errors.assertClean();
});

async function freshProject(page: Page) {
  const errors = await launchStudio(page, { e2eTestMode: true, dismissModal: false });
  await page.waitForFunction(() => !!(window as unknown as Studio).electronAPI?.binding);
  const project = await page.evaluate(async () => {
    const { binding, projectBinding } = (window as unknown as Studio).electronAPI;
    const created = await binding.newProject({ name: 'Arrangement parity' });
    const { project } = await projectBinding.getCurrentProject();
    if (!created.success || !created.projectId || created.projectId !== project.id) throw Error('New project failed');
    return project;
  });
  expect(project.activeSceneId).toBeTruthy();
  return { errors, project };
}

// Run with STUDIO_PARITY=1. The browser shim currently lacks the local
// editor's document and transport. Keep the Electron assertions strict.
test.describe('Local Arranger parity @web', () => {
  test.skip(process.env.STUDIO_PARITY !== '1', 'Requires the local Arranger bridge in Web Studio');

  test('seed scenes, edit, undo, redo and reopen the saved timeline', async ({ webContext }) => {
    const page = await webContext.newPage();
    const { errors, project } = await freshProject(page);
    const chorus = await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.createScene('Chorus'));
    expect(chorus.success).toBe(true);
    expect(chorus.sceneId).toBeTruthy();
    expect(chorus.sceneId).not.toBe(project.activeSceneId);
    // Rebind the renderer to the project made through the API.
    await page.reload({ waitUntil: 'domcontentloaded' });
    const doc = await exerciseArrangementEditor(page, project.id, [project.activeSceneId, chorus.sceneId]);
    const saved = await page.evaluate(id => (window as unknown as Studio).electronAPI.binding.saveProject(id), project.id);
    expect(saved.success).toBe(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Show arranger' }).click();
    expect((await arrangementView(page, project.id)).doc).toEqual(doc);
    await expect(page.locator('[data-sas-part="instance-label"]').first()).toHaveText('Cold open');
    await errors.assertClean();
  });

  test('play a real synth layer, follow its meter and playhead, then stop and leave Arrange', async ({ webContext }) => {
    const page = await webContext.newPage();
    const { errors, project } = await freshProject(page);
    const trackId = await page.evaluate(async scene => {
      const { pluginHost } = (window as unknown as Studio).electronAPI;
      const synth = '@signalsandsorcery/synth-generator';
      const { id } = await pluginHost.invoke<{ id: string }>(synth, 'createTrack', [{
        name: 'Arranged lead', role: 'lead', meta: { presetId: 'lead-bright-square' },
      }], scene);
      const notes = Array.from({ length: 16 }, (_, startBeat) => ({
        startBeat, durationBeats: 0.75, pitch: 60, velocity: 110,
      }));
      const written = await pluginHost.invoke<{ success: boolean }>(synth, 'writeMidiClip', [id, { notes }], scene);
      if (!id || !written.success) throw Error('Failed to write arranged lead');
      return id;
    }, project.activeSceneId);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Show arranger' }).click();
    await exerciseArrangementPlayback(page, project.id, trackId);
    await errors.assertClean();
  });
});
