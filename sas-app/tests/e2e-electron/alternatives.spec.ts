import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { heard } from '../flows/mixer';
import { openPanel, rows, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, master, panel, pitchOf, tool, type Studio } from './tones';

/*
 * Alternatives on Desktop: the dot beside each one follows the engine's turns and the sound at the master output. Three
 * alternatives at three levels; the middle one is two layers.
 */

/** The rows whose dot says they play, by track id. */
const dots = (page: Page) => page.locator('[data-testid^="sdk-alt-active-"][title="Playing this loop"]')
  .evaluateAll(all => all.map(dot => dot.getAttribute('data-testid')!.slice('sdk-alt-active-'.length)));

type Status = { scenes: { groups: { activeOrder: number | null; members: { trackId: string; order: number; userMuted: boolean }[] }[] }[] };
/** What the engine plays now: the unit, and its members that are not muted. */
async function playing(page: Page): Promise<{ order: number | null; ids: string[] }> {
  const [group] = ((await tool(page, 'track_alternatives', { action: 'status' })) as Status).scenes[0]!.groups;
  return { order: group!.activeOrder, ids: group!.members.filter(m => m.order === group!.activeOrder && !m.userMuted).map(m => m.trackId) };
}

/** The exported song's pitch in each section after the first, `seconds` long. The export's sheet is answered. */
async function songPitches(page: Page, app: ElectronApplication, folder: string, sections: number, seconds: number): Promise<number[]> {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const { buttons = [] } = args[args.length - 1] as { buttons?: string[] };
      return { response: buttons.indexOf('Allow'), checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
  const { jobId } = await tool(page, 'arrangement_export', { outputs: ['mix'], path: folder, name: 'song', tail: '0' });
  type Job = { status: string; error?: string; result?: { changes?: { files?: { kind: string; path: string }[] } } };
  let job = { status: 'running' } as Job;
  await expect.poll(async () => {
    job = (await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 })) as Job;
    return job.error ?? job.status;
  }, { timeout: 60_000, message: 'the song is exported' }).toBe('completed');
  const mix = job.result!.changes!.files!.find(f => f.kind === 'mix')!.path;
  return Array.from({ length: sections }, (_, i) => pitchOf(mix, (i + 1) * seconds));
}

test.describe('Alternatives in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(110_000);

  test('the dot follows the turns and the sound, and Mute stays the musician\'s own', async ({ page }, info) => {
    let file = 0;
    const { sceneId, ids } = await compose(page, () => info.outputPath(`${file++}.wav`),
      [['synth', 480, 0.002], ['synth', 480, 0.1], ['synth', 600, 0.03], ['synth', 480, 0.01]]);
    await tool(page, 'track_alternatives', { action: 'group', units: [[ids[0]], [ids[1], ids[2]], [ids[3]]] });
    await expect(page.locator('[data-testid^="sdk-alt-active-"]')).toHaveCount(4);
    await page.getByTestId('deck-play-button').first().click();
    await expect.poll(() => master(page), { message: 'the scene is heard' }).toBeGreaterThan(-90);
    await openPanel(page, 'synths');

    /** The next turn begins; the dot is there within a second. Returns the unit. */
    const nextTurn = async (): Promise<number> => {
      const before = (await playing(page)).order;
      await expect.poll(async () => (await playing(page)).order, { intervals: [50], timeout: 12_000, message: 'the next turn' }).not.toBe(before);
      const now = await playing(page);
      await expect.poll(async () => (await dots(page)).sort(), { intervals: [50], timeout: 1_000, message: 'the dot follows' }).toEqual(now.ids.sort());
      expect((await rows(page)).map(row => row.muted), 'a turn lights no Mute').toEqual([false, false, false, false]);
      return now.order!;
    };
    const level: number[] = [];
    for (let turn = 0; turn < 7 && [0, 1, 2].some(order => level[order] === undefined); turn += 1) {
      const order = await nextTurn();
      const now = await heard(page, { master: () => master(page) });
      // On a busy computer the listening can last into the next turn: that is no reading.
      if ((await playing(page)).order === order) level[order] = now;
    }
    expect(Object.keys(level), 'each alternative was heard in its turn').toEqual(['0', '1', '2']);
    expect(level[1]! - level[2]!, `heard ${level}`).toBeGreaterThan(12);
    expect(level[2]! - level[0]!, `heard ${level}`).toBeGreaterThan(8);

    // A change of volume or pan pushes a row's state again: the dot stays with the sound.
    const now = await playing(page);
    for (const id of ids) await panel(page, SYNTH, sceneId, 'setTrackPan', id, 0.1);
    await page.waitForTimeout(500);
    if ((await playing(page)).order === now.order) expect((await dots(page)).sort()).toEqual(now.ids.sort());

    // One layer muted: the other keeps the turn and the dot.
    while ((await playing(page)).order !== 1) await page.waitForTimeout(100);
    await panel(page, SYNTH, sceneId, 'setTrackMute', ids[1], true);
    await expect.poll(() => dots(page), { intervals: [50], timeout: 1_000, message: 'the muted layer loses its dot' }).toEqual([ids[2]]);
    expect((await playing(page)).order, 'the alternative keeps its turn').toBe(1);
    expect((await rows(page)).find(row => row.id === ids[1])?.muted, 'its Mute is lit').toBe(true);
  });

  test('an alternative muted whole in its turn is silence without a dot until the next one by order', async ({ page }, info) => {
    let file = 0;
    const { sceneId, ids } = await compose(page, () => info.outputPath(`${file++}.wav`),
      [['synth', 480, 0.03], ['synth', 480, 0.1], ['synth', 600, 0.1], ['synth', 480, 0.03]]);
    await tool(page, 'track_alternatives', { action: 'group', units: [[ids[0]], [ids[1], ids[2]], [ids[3]]] });
    await page.getByTestId('deck-play-button').first().click();
    await openPanel(page, 'synths');
    // The turn of the two layers has just begun: about eight seconds are left of it.
    const order = async () => (await playing(page)).order;
    await expect.poll(order, { intervals: [50], timeout: 20_000, message: 'the first alternative\'s turn' }).toBe(0);
    await expect.poll(order, { intervals: [50], timeout: 12_000, message: 'the two layers\' turn' }).toBe(1);
    for (const id of [ids[1], ids[2]]) await panel(page, SYNTH, sceneId, 'setTrackMute', id, true);

    await page.waitForTimeout(1500); // the meter falls
    for (const until = Date.now() + 3000; Date.now() < until; await page.waitForTimeout(50)) {
      expect(await master(page), 'the rest of the turn is silence').toBeLessThan(-90);
    }
    expect(await dots(page), 'and no alternative shows a dot').toEqual([]);
    await expect.poll(order, { intervals: [50], timeout: 8_000, message: 'then the next by order' }).toBe(2);
    await expect.poll(() => master(page), { message: 'which is heard' }).toBeGreaterThan(-60);
    await expect.poll(() => dots(page), { intervals: [50], timeout: 1_000, message: 'and has the dot' }).toEqual([ids[3]]);
  });

  test('a song plays the take chosen for a section, also after the project is opened again', async ({ page, electronApp }, info) => {
    let file = 0;
    const { sceneId, ids } = await compose(page, () => info.outputPath(`${file++}.wav`),
      [['synth', 480, 0.1], ['synth', 600, 0.1], ['synth', 720, 0.1]]);
    await tool(page, 'track_alternatives', { action: 'group', units: ids.map(id => [id]) });
    // Start arrangement places each scene once: the new project's empty one, then this one.
    await page.getByRole('button', { name: 'Show arranger' }).click();
    await page.getByTestId('arrangement-start').click();
    await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
    for (let n = 0; n < 2; n += 1) await tool(page, 'arrangement_insert_instance', { scene: sceneId, lengthBars: 4 });
    const listen = (name: string) => songPitches(page, electronApp, info.outputPath(name), 3, 8);
    expect(await listen('in-order'), 'take 1, 2, 3 by position').toEqual([480, 600, 720]);

    await tool(page, 'arrangement_assign_takes', { index: 2, take: 3 });
    const { path } = (await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project;
    await tool(page, 'project_close', {});
    await tool(page, 'project_open', { path });
    expect(await listen('chosen'), 'its second section plays take 3').toEqual([480, 720, 720]);

    // The musician's own button puts them back, as one step of the arranger's Undo.
    const button = page.getByTestId('assign-takes-run');
    await button.click();
    await expect(button, 'nothing is left to put in order').toBeDisabled();
    expect(await listen('button'), 'in order again').toEqual([480, 600, 720]);
    await page.getByTestId('assign-takes-undo').click();
    await expect(button, 'there is something to put in order again').toBeEnabled();
    expect(await listen('undone'), 'Undo gives the choice back').toEqual([480, 720, 720]);
  });
});
