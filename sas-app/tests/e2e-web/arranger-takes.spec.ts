/** Takes in the Arranger: each section plays its turn's take, a take chosen in the section's menu is the one heard. */
import type { Page } from '@playwright/test';
import type { ArrangementLevelsEvent } from '../../src/shared/types/arrangement-editor.types';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { startArrangement } from './helpers/studio-harness';
import { onlyOnDesktop } from './helpers/web-surface';

onlyOnDesktop('The timeline', 'alternatives.spec.ts');

const SYNTH = '@signalsandsorcery/synth-generator';
type Reply = { data: { bpm: number; doc: { instances: Record<string, { altPicks?: object }> } } };
type Lab = Window & {
  electronAPI: {
    pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<{ id: string }> };
    projectBinding: { getCurrentProject(): Promise<{ project: { id: string } }> };
    scene: { setBars(sceneId: string, bars: number): Promise<unknown> };
    arrangement: {
      getView(): Promise<Reply>;
      stop(rewind: boolean): Promise<unknown>;
      setLevelStreaming(on: boolean): Promise<unknown>;
      on(channel: 'engine:arrangementLevels', heard: (event: ArrangementLevelsEvent) => void): () => void;
    };
  };
};
const picks = (page: Page): Promise<(object | null)[]> => page.evaluate(async () =>
  Object.values((await (window as unknown as Lab).electronAPI.arrangement.getView()).data.doc.instances).map(i => i.altPicks ?? null));

/** Plays from the top and names, in order, the takes heard for `ms`. */
async function heard(page: Page, names: Record<string, string>, ms: number): Promise<string[]> {
  const play = page.getByTestId('arrangement-play');
  await page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.stop(true));
  await play.click();
  await expect(play).toHaveText('Stop');
  const order = await page.evaluate(async ([who, time]) => {
    const { arrangement } = (window as unknown as Lab).electronAPI;
    const runs: { name: string; count: number }[] = [];
    await arrangement.setLevelStreaming(true);
    const off = arrangement.on('engine:arrangementLevels', ({ tracks }) => {
      const now = Object.entries(tracks).filter(([, m]) => m.peakDb > -50).map(([key]) => who[key.split('|')[1]]).filter(Boolean).sort().join('+');
      const last = runs.at(-1);
      if (last?.name === now) last.count++;
      else runs.push({ name: now, count: 1 });
    });
    await new Promise(resolve => setTimeout(resolve, time));
    off();
    return runs.filter(r => r.name && r.count > 5).map(r => r.name);
  }, [names, ms] as const);
  await play.click();
  return order;
}

test('arranger takes: the take chosen for a section is heard, saved, and put back in order in one step @web', async ({ page }) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(15_000);
  await openNewProject(page, 'Takes');
  const names = await page.evaluate(async (synth) => {
    const { pluginHost, scene } = (window as unknown as Lab).electronAPI;
    const made: Record<string, string> = {};
    let sceneId = '';
    for (const [name, pitch] of [['one', 60], ['two', 67]] as const) {
      const track = await pluginHost.invoke(synth, 'createTrack', [{ name, role: 'lead', meta: { presetId: 'lead-bright-square' } }]) as { id: string; sceneId: string };
      const notes = Array.from({ length: 8 }, (_, i) => ({ startBeat: i / 2, durationBeats: 0.5, pitch, velocity: 110 }));
      await pluginHost.invoke(synth, 'writeMidiClip', [track.id, { notes }]);
      made[track.id] = name;
      sceneId = track.sceneId;
    }
    await scene.setBars(sceneId, 2);
    await pluginHost.invoke(synth, 'groupTrackAlternatives', [Object.keys(made)]);
    return made;
  }, SYNTH);
  await startArrangement(page);
  // The scene twice, so that its two takes have their turns.
  const blocks = page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]');
  await blocks.first().click();
  await page.keyboard.press('ControlOrMeta+d');
  await expect(blocks).toHaveCount(2);
  const bpm = await page.evaluate(async () => (await (window as unknown as Lab).electronAPI.arrangement.getView()).data.bpm);
  const song = (4 * 4 * 60_000) / bpm - 400;
  expect(await heard(page, names, song)).toEqual(['one', 'two']);
  await expect(page.getByTestId('assign-takes')).toHaveCount(0);

  await blocks.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Take/ }).click();
  await page.getByRole('menuitem', { name: '2 · two' }).click();
  await expect.poll(() => picks(page)).toEqual(expect.arrayContaining([null, expect.any(Object)]));
  expect(await heard(page, names, song)).toEqual(['two']);

  await page.reload();
  await apiReady(page);
  await page.getByRole('button', { name: 'Show arranger' }).click();
  expect((await picks(page)).filter(Boolean)).toHaveLength(1);
  await page.getByTestId('assign-takes-run').click();
  await expect(page.getByTestId('assign-takes-result')).toContainText('takes 1 · 2');
  expect(await picks(page)).toEqual([null, null]);
  expect(await heard(page, names, song)).toEqual(['one', 'two']);
  await page.getByTestId('assign-takes-undo').click();
  await expect.poll(async () => (await picks(page)).filter(Boolean).length).toBe(1);
});
