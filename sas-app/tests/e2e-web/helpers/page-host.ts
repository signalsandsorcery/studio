import { expect, type Page } from '@playwright/test';
import { apiReady, project, SYNTH, type Studio } from '../../flows/studio-page';

type Web = Studio & { electronAPI: {
  binding: { newProject(options: { name: string }): Promise<{ success: boolean }> };
  projectBinding: { saveSceneContractPrompt(sceneId: string, prompt: string): Promise<{ success: boolean }> };
} };

/**
 * The Web side of the flows shared with Desktop's agent specs. Web has no tool door (tools.execute refuses), so a
 * flow's edits go through the page's own API. The page shows an edit made that way at once, as on Desktop.
 */
export async function openNewProject(page: Page, name: string, panel = SYNTH) {
  // The guest sign-up prompt would cover the controls after a reload.
  await page.addInitScript(() => { (window as unknown as { __E2E_TEST_MODE__: boolean }).__E2E_TEST_MODE__ = true; });
  const reload = async () => { await page.reload(); await apiReady(page); };
  const made = await page.evaluate(name => (window as unknown as Web).electronAPI.binding.newProject({ name }), name);
  expect(made.success).toBe(true);
  // The panels stay locked until the scene is described.
  const scene = (await project(page)).active_scene_id;
  expect(await page.evaluate(scene => (window as unknown as Web).electronAPI.projectBinding
    .saveSceneContractPrompt(scene, 'warm lofi'), scene)).toMatchObject({ success: true });
  await reload();
  return {
    /** One call of the panel's host API (the synth panel's, unless another was asked for), in the active scene. */
    plugin: <T>(method: string, args: unknown[]) => page.evaluate(({ plugin, method, args }) =>
      (window as unknown as Web).electronAPI.pluginHost.invoke(plugin, method, args) as Promise<T>, { plugin: panel, method, args }),
  };
}
