import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expectProjectTitle, nameNewProject, projectCommand } from '../flows/project-menu';
import { apiReady, openPanel, project } from '../flows/studio-page';
import { accountService } from './account-service';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, heard, ownLibrary, panel, PARTS, play, quarters, silent, tool, type Studio } from './tones';

const DRUMS = '@signalsandsorcery/drum-generator', SYNTH = '@signalsandsorcery/synth-generator', BASS = '@signalsandsorcery/bass-generator';
const undo = async (page: Page): Promise<void> => {
  const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
  expect(undone, undone.error).toMatchObject({ ok: true });
};

test.describe('What belongs to a whole song, by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(240_000);

  test('Drum fills: three are made and heard in the last bar, one is made anew, one more is added, and each is deleted and brought back', async ({ page, electronApp }, info) => {
    const service = await accountService(electronApp);
    try {
      await allow(electronApp);
      const { sceneId } = await compose(page, (name) => info.outputPath(name), []);
      await ownLibrary(page, info.outputPath('sounds'), 'drums');
      await page.reload();
      await apiReady(page);
      await openPanel(page, 'drums');
      const drums = page.getByTestId('accordion-section-drums');
      await drums.getByTestId('add-drum-track-button').click();
      await drums.getByTestId('sdk-prompt-input').fill('a calm line');
      await drums.getByTestId('sdk-generate-button').click();
      const notes = async (): Promise<unknown[]> => {
        const [track] = await panel(page, DRUMS, sceneId, 'getPluginTracks') as { id: string }[];
        return track ? ((await panel(page, DRUMS, sceneId, 'readMidiNotes', track.id)) as { clips: { notes: unknown[] }[] }).clips[0]?.notes ?? [] : [];
      };
      await expect.poll(async () => (await notes()).length, { timeout: 30_000 }).toBe(16);
      // Nothing in the last bar: what is heard there is a fill.
      const [{ id }] = await panel(page, DRUMS, sceneId, 'getPluginTracks') as [{ id: string }];
      await panel(page, DRUMS, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 12 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 1, velocity: 100 })) });
      const last = async (): Promise<number> => (await quarters(page, 8))[3]!.left;
      await play(page);
      expect((await heard(page)).level, 'the groove is heard').toBeGreaterThan(-45);
      expect(await last(), 'and stops before the last bar').toBeLessThan(-50);

      const fills = drums.locator('[data-testid^="drum-fill-row-"]');
      await drums.getByTestId('drum-fills-cta').click();
      await expect(fills).toHaveCount(3, { timeout: 60_000 });
      await page.screenshot({ path: info.outputPath('fills.png') });
      await expect.poll(last, { message: 'a fill in the last bar', timeout: 60_000 }).toBeGreaterThan(-45);
      const names = (): Promise<string[]> => fills.evaluateAll((rows) => rows.map((row) => /Roll \d+/.exec(row.textContent ?? '')?.[0] ?? '?'));
      const before = await names();
      expect(new Set(before).size).toBe(3);

      await drums.locator('[data-testid^="drum-fill-regen-"]').first().click();
      await drums.locator('[data-testid^="drum-fill-regen-go-"]').click();
      await expect.poll(async () => (await names()).filter((name) => !before.includes(name)).length, 'one is another').toBe(1);
      expect(await names()).toHaveLength(3);
      await drums.getByTestId('drum-fills-add').click();
      await expect(fills).toHaveCount(4, { timeout: 30_000 });

      await page.waitForTimeout(2500);
      for (const left of [3, 2, 1, 0]) {
        await drums.locator('[data-testid^="drum-fill-delete-"]').first().click();
        await expect(fills).toHaveCount(left);
      }
      await expect.poll(last, { message: 'no fill is left', timeout: 60_000 }).toBeLessThan(-50);
      await undo(page);
      await expect(fills, 'one Undo').toHaveCount(1);
      await expect.poll(last, { message: 'heard again', timeout: 60_000 }).toBeGreaterThan(-45);
      await play(page);
      await silent(page);
    } finally {
      expect.soft(service.refused).toEqual([]);
      await service.close();
    }
  });

  test('Freeze of the scene and of all scenes sounds as before, the exports for Ableton are cleared, and the song gives way to another one and comes back', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, (name) => info.outputPath(name), PARTS);
    const { path: first } = await project(page) as unknown as { path: string };
    const second = String((await tool(page, 'scene_create', { name: 'Other' })).sceneId);
    await tool(page, 'scene_activate', { sceneId: second });
    await panel(page, SYNTH, second, 'createTrack', { name: 'Lone', role: 'pads', loadSynth: true }).then((made) =>
      panel(page, SYNTH, second, 'writeMidiClip', (made as { id: string }).id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }] }));
    await tool(page, 'scene_activate', { sceneId });
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'scenes');
    const all = page.getByTestId('freeze-all-btn'), count = page.getByTestId('freeze-all-count');
    const one = page.locator(`[data-testid$="-freeze-btn-${sceneId}"]`), inScene = page.locator(`[data-testid$="-freeze-count-${sceneId}"]`);
    const frozen = async (): Promise<boolean[]> => Promise.all([SYNTH, BASS].map(async (plugin) => {
      const [track] = await panel(page, plugin, sceneId, 'getPluginTracks') as { id: string }[];
      return (await panel(page, plugin, sceneId, 'getTrackFreezeState', track!.id) as { frozen: boolean }).frozen;
    }));
    /** A freeze stops what plays, so each time it is played anew. */
    const level = async (): Promise<number> => {
      await play(page);
      const { level } = await heard(page);
      await play(page);
      await silent(page);
      return level;
    };
    const live = await level();
    expect(live).toBeGreaterThan(-40);
    await play(page);
    await one.click();
    await expect(inScene).toHaveText('2/2', { timeout: 60_000 });
    await expect(count).toHaveText('2/3');
    expect(await frozen()).toEqual([true, true]);
    await silent(page, 'it has stopped for it');
    expect(Math.abs(await level() - live), 'the frozen scene sounds the same').toBeLessThan(1);
    await all.click();
    await expect(count).toHaveText('3/3', { timeout: 60_000 });
    await page.screenshot({ path: info.outputPath('frozen.png') });
    await all.click();
    await expect(count).toHaveCount(0, { timeout: 60_000 });
    expect(await frozen()).toEqual([false, false]);
    expect(Math.abs(await level() - live), 'and so does the thawed one').toBeLessThan(1);

    // What was sent to Ableton goes, after a question.
    await tool(page, 'ableton_clear_exports', {}); // those of an earlier test
    await page.locator(`[data-testid$="-export-ableton-btn-${sceneId}"]`).first().click();
    await expect(page.getByText(/^Sent to Ableton/)).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
    const clear = page.getByTestId('clear-ableton-exports-btn');
    await page.getByRole('button', { name: /File Locations/ }).click();
    await clear.scrollIntoViewIfNeeded();
    page.on('dialog', () => undefined); // Electron answers the page's question itself, by its own dialog
    const asked = await electronApp.evaluateHandle(({ dialog }) => {
      const words: string[] = [];
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const { message, buttons = [] } = (args.length > 1 ? args[1] : args[0]) as { message: string; buttons?: string[] };
        words.push(message);
        return { response: buttons.indexOf('Cancel'), checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
      return words;
    });
    await clear.click();
    await expect.poll(() => asked.jsonValue()).toEqual([expect.stringContaining('Delete all staged Ableton export bundles?')]);
    await expect(clear).toBeEnabled();
    await expect(page.getByText('Exports cleared')).toHaveCount(0);
    await allow(electronApp);
    await clear.click();
    await expect(page.getByText('Removed 1 export bundle.')).toBeVisible();
    await page.reload();
    await apiReady(page);

    // Another song, and back to this one from the list.
    await tool(page, 'project_save', {});
    await page.getByTitle('Project options', { exact: true }).click();
    await page.getByTestId('project-menu-new').click();
    await nameNewProject(page, 'Second song');
    await expectProjectTitle(page, 'Second song');
    const list = page.locator('.project-selector');
    await projectCommand(page, 'Switch Project...');
    await page.screenshot({ path: info.outputPath('list.png') });
    await expect(list.locator('.project-selector-row')).toHaveCount(1);
    await list.getByRole('button', { name: 'Cancel' }).click();
    await expect(list).toHaveCount(0);
    await expectProjectTitle(page, 'Second song');
    await projectCommand(page, 'Switch Project...');
    await list.locator('.project-selector-row-btn').click();
    await expect(list).toHaveCount(0, { timeout: 60_000 });
    await expect.poll(async () => (await project(page) as unknown as { path: string }).path).toBe(first);
    expect(Math.abs(await level() - live), 'this song is heard').toBeLessThan(1);
    // Taken off the list: its folder stays.
    await projectCommand(page, 'Switch Project...');
    await list.getByRole('button', { name: 'Remove Second song from the list' }).click();
    await expect(list.locator('.project-selector-row')).toHaveCount(0);
    await expect(list).toContainText('No other projects available.');
    await list.getByRole('button', { name: 'Close' }).click();
    expect(existsSync(first)).toBe(true);
    expect(readdirSync(join(first, '..')).some((name) => name.startsWith('Second song'))).toBe(true);
  });
});
