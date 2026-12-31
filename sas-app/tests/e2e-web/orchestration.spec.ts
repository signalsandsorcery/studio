import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import type { Page } from '@playwright/test';
import { exerciseContractOneUndo, exerciseOrchestration, exerciseRefusedContract, exerciseTempoLock, type ContractHost } from '../flows/orchestration';
import { openNewProject } from './helpers/page-host';

type Web = { electronAPI: { projectBinding: {
  createScene(name: string): Promise<{ success: boolean; id: string }>;
  switchActiveScene(id: string): Promise<boolean>;
  saveTempo(bpm: number): Promise<{ success: boolean }>;
} } };

/** Web's seams are the page API's own calls. */
const contractSeams = (page: Page): ContractHost => ({
  stubContractGenerator: async reply => {
    await page.evaluate(reply => {
      const asked: unknown[] = [];
      const seam = window as unknown as { contractAsked: unknown[]; electronAPI: { contractPrompt: { generate: unknown } } };
      seam.contractAsked = asked;
      seam.electronAPI.contractPrompt.generate = async (params: { sceneId?: string }) => { asked.push(params?.sceneId); return reply; };
    }, reply);
    return () => page.evaluate(() => (window as unknown as { contractAsked: unknown[] }).contractAsked);
  },
  refuseContractPrompt: error => page.evaluate(error => {
    (window as unknown as { electronAPI: { projectBinding: { saveSceneContractPrompt: unknown } } })
      .electronAPI.projectBinding.saveSceneContractPrompt = async () => ({ success: false, error });
  }, error),
});

test('orchestration: a scene and a tempo set through the page API are shown, unannounced; Add Scene adds one @web', async ({ page }) => {
  await openNewProject(page, 'Scenes');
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
    ...contractSeams(page),
    announces: false,
  });
});

test('orchestration: a contract whose prompt the store refuses leaves the scene as it was, and says so once @web', async ({ page }) => {
  await openNewProject(page, 'Refused contract');
  await exerciseRefusedContract(page, contractSeams(page));
});

test('orchestration: a refused description that also set the length and the meter is taken back whole @web', async ({ page }) => {
  await openNewProject(page, 'Refused waltz');
  await exerciseRefusedContract(page, contractSeams(page), 'length and meter too');
});

test('orchestration: one description is one Undo: it restores key, chords, genre, prompt, length, meter and tempo, and one Redo returns them @web', async ({ page }) => {
  await openNewProject(page, 'One undo');
  await exerciseContractOneUndo(page, contractSeams(page));
});

test('orchestration: the second scene holds the tempo, whatever its description asks for, and deleting it frees the tempo @web', async ({ page }) => {
  await openNewProject(page, 'One tempo');
  await exerciseTempoLock(page, contractSeams(page));
});
