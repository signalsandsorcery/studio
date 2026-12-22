import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseOrchestration } from '../flows/orchestration';
import { openNewProject } from './helpers/page-host';

type Web = { electronAPI: { projectBinding: {
  createScene(name: string): Promise<{ success: boolean; id: string }>;
  switchActiveScene(id: string): Promise<boolean>;
  saveTempo(bpm: number): Promise<{ success: boolean }>;
} } };

test('orchestration: a scene and a tempo set through the page API are shown, unannounced; Add Scene adds one @web', async ({ page }) => {
  const web = await openNewProject(page, 'Scenes');
  await exerciseOrchestration(page, {
    createScene: async name => {
      const made = await page.evaluate(name => (window as unknown as Web).electronAPI.projectBinding.createScene(name), name);
      expect(made.success).toBe(true);
      return made.id;
    },
    activate: async id => {
      expect(await page.evaluate(id => (window as unknown as Web).electronAPI.projectBinding.switchActiveScene(id), id)).toBe(true);
    },
    setTempo: async bpm => {
      expect(await page.evaluate(bpm => (window as unknown as Web).electronAPI.projectBinding.saveTempo(bpm), bpm))
        .toMatchObject({ success: true });
    },
    shows: async () => {},
    announces: false,
    newSceneBecomesActive: false,
  });
});
