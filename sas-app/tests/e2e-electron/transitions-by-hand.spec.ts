import { writeFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { apiReady, openPanel, project } from '../flows/studio-page';
import { accountService } from './account-service';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, master, ownLibrary, panel, play, quarters, sideWav, silent, tool, type Studio } from './tones';

/** The board on which a panel's transitions are laid out, and the rows that come of it, by hand. What one scene plays is on the left only, the other's on the right. */

const LOOPS = '@signalsandsorcery/loops', SYNTH = '@signalsandsorcery/synth-generator', BASS = '@signalsandsorcery/bass-generator';
const undo = async (page: Page): Promise<void> => {
  const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
  expect(undone, undone.error).toMatchObject({ ok: true });
};
const activate = async (page: Page, sceneId: string): Promise<void> => {
  await tool(page, 'scene_activate', { sceneId });
  await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
};
/** Two scenes with what `fill` puts there, and by hand the scene from one to the other, four bars long and on the deck. */
async function bridged(page: Page, fill: (sceneId: string, side: 'From' | 'To') => Promise<void>): Promise<string> {
  expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
  const ids: string[] = [];
  for (const side of ['From', 'To'] as const) {
    const sceneId = String((await tool(page, 'scene_create', { name: side })).sceneId);
    await activate(page, sceneId);
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
    await fill(sceneId, side);
    ids.push(sceneId);
  }
  await page.reload();
  await apiReady(page);
  const scenes = async (): Promise<string[]> => ((await tool(page, 'scene_get_all', { nonce: Math.random() })).scenes as Array<{ id: string }>).map(({ id }) => id);
  const before = await scenes();
  await openPanel(page, 'chords');
  const modal = page.getByTestId('create-transition-modal');
  await page.getByTestId('create-transition-btn').click();
  await page.getByTestId('create-transition-modal-cancel-btn').click();
  await expect(modal).toHaveCount(0);
  expect(await scenes(), 'Cancel makes nothing').toEqual(before);
  await page.getByTestId('create-transition-btn').click();
  await page.getByTestId('create-transition-modal-source-select').selectOption(ids[0]!);
  await page.getByTestId('create-transition-modal-target-select').selectOption(ids[1]!);
  await page.getByTestId('create-transition-modal-bars-option-4').click();
  await expect(page.getByTestId('create-transition-modal-length-note')).toContainText('4 bars');
  await expect(page.getByTestId('create-transition-modal-compat-hint')).toContainText('100/100');
  await page.getByTestId('create-transition-modal-create-btn').click();
  await expect(modal).toHaveCount(0, { timeout: 40_000 });
  const made = (await scenes()).filter((id) => !before.includes(id));
  expect(made).toHaveLength(1);
  await activate(page, made[0]!);
  return made[0]!;
}
/** What the board says, row by row: the one that goes, what is made of it, the one that comes. */
const board = (at: Locator, prefix: string): Promise<string[]> => at.locator(`[data-testid^="${prefix}-row-"]`).evaluateAll((rows) => rows.map((row) => {
  const cell = (one: Element): string => one.textContent!.includes('gap —') ? 'gap' : one.querySelector('.truncate')?.textContent ?? '';
  const [origin, middle, target] = [...row.children];
  return [cell(origin!), middle!.querySelector('select')?.value ?? middle!.firstElementChild!.textContent, cell(target!)].join(' | ');
}));

test.describe('Transitions by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(300_000);

  test('Loops: rows are paired, moved and parted on the board, each kind of fade is made, heard and deleted, and the rest at once', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const scene = await bridged(page, async (sceneId, side) => {
      // Not one sound is the same as another: two equal files are one loop in the library.
      for (const [name, level] of side === 'From' ? [['Drums', 0.1], ['Keys', 0.09], ['Voice', 0.11]] as const : [['Beat', 0.1], ['Strings', 0.09]] as const) {
        const file = info.outputPath(`${name} 120bpm.wav`);
        writeFileSync(file, sideWav(8, side === 'From' ? level : 0, side === 'From' ? 0 : level));
        const { samples } = await panel(page, LOOPS, sceneId, 'importSamples', [file]) as { samples: Array<{ id: string }> };
        await panel(page, LOOPS, sceneId, 'createSampleTrack', samples[0]!.id, { name });
      }
    });
    const loops = page.getByTestId('accordion-section-samples');
    const P = 'loops-transition-designer';
    const toggle = loops.getByTestId('loops-view-toggle');
    await openPanel(page, 'samples');
    await expect(toggle).toContainText('0/5');
    await toggle.click();
    await expect.poll(() => board(loops, P)).toEqual(['Drums | Crossfade | Beat', 'Keys | Crossfade | Strings', 'Voice | fade | gap']);
    await page.screenshot({ path: info.outputPath('board.png') });
    // The same on the side it goes to.
    const going = loops.locator(`[data-testid^="${P}-target-cell-"]`);
    await going.first().dragTo(going.nth(1));
    await expect.poll(() => board(loops, P)).toEqual(['Drums | Crossfade | Strings', 'Keys | Crossfade | Beat', 'Voice | fade | gap']);
    await going.first().hover();
    await loops.getByTestId(`${P}-target-insert-gap-0`).click();
    await expect.poll(() => board(loops, P)).toEqual(['Drums | fade | gap', 'Keys | Crossfade | Strings', 'Voice | Crossfade | Beat']);
    await loops.getByTestId(`${P}-target-remove-gap-0`).click();
    await going.first().dragTo(going.nth(1));
    await expect.poll(() => board(loops, P)).toEqual(['Drums | Crossfade | Beat', 'Keys | Crossfade | Strings', 'Voice | fade | gap']);

    // Moved within its column, and parted from the one opposite.
    await loops.locator(`[data-testid^="${P}-origin-cell-"]`).first().dragTo(loops.locator(`[data-testid^="${P}-origin-cell-"]`).nth(1));
    await expect.poll(() => board(loops, P)).toEqual(['Keys | Crossfade | Beat', 'Drums | Crossfade | Strings', 'Voice | fade | gap']);
    await loops.locator(`[data-testid^="${P}-origin-cell-"]`).first().hover();
    await loops.getByTestId(`${P}-origin-insert-gap-0`).click();
    const parted = ['gap | fade | Beat', 'Keys | Crossfade | Strings', 'Drums | fade | gap', 'Voice | fade | gap'];
    await expect.poll(() => board(loops, P)).toEqual(parted);
    await loops.getByTestId(`${P}-origin-remove-gap-0`).click();
    await expect.poll(() => board(loops, P)).toHaveLength(3);
    await loops.locator(`[data-testid^="${P}-origin-cell-"]`).first().hover();
    await loops.getByTestId(`${P}-origin-insert-gap-0`).click();
    await expect.poll(() => board(loops, P)).toEqual(parted);
    await page.reload();
    await apiReady(page);
    await activate(page, scene);
    await openPanel(page, 'samples');
    await toggle.click();
    await expect.poll(() => board(loops, P), 'as it was laid out').toEqual(parted);

    // Every kind of fade of the last row, one after the other, alone in the scene.
    const fades = loops.getByTestId('fade-track-row');
    for (const kind of ['stutter', 'chopped', 'delay', 'filter', 'tape-stop', 'fade']) {
      await loops.getByTestId(`${P}-effect-3`).selectOption(kind);
      await loops.getByTestId(`${P}-create-3`).click();
      await expect(toggle, `${kind}: ${await loops.innerText()}`).toContainText('1/5', { timeout: 60_000 });
      await expect.poll(() => board(loops, P)).toHaveLength(3);
      await toggle.click();
      await expect(fades).toHaveCount(1);
      await expect(loops.getByTestId('fade-direction-badge')).toContainText(/out/i);
      await play(page);
      const quarter = await quarters(page, 8);
      await expect(fades).toContainText('Voice 120bpm.wav');
      console.log('LOOK', kind, JSON.stringify(quarter.map(({ left }) => Math.round(left))), (await fades.innerText()).replace(/\s+/g, ' '));
      expect(quarter[0]!.left, `${kind} begins loud`).toBeGreaterThan(-35);
      expect(quarter[0]!.right, `${kind}: only the one that goes`).toBeLessThan(-60);
      await play(page);
      await loops.getByTestId('fade-delete-button').click();
      await page.getByTestId('fade-delete-confirm-cancel').click();
      await expect(loops.getByTestId('fade-track-row'), 'kept after Cancel').toHaveCount(1);
      await loops.getByTestId('fade-delete-button').click();
      await page.getByTestId('fade-delete-confirm-confirm').click();
      await expect(fades).toHaveCount(0);
      await toggle.click();
      await expect.poll(() => board(loops, P), 'back on the board').toHaveLength(4);
    }

    // The pair: across from left to right, then moved late by hand, and back with one Undo.
    await loops.getByTestId(`${P}-create-1`).click();
    await expect(toggle).toContainText('2/5', { timeout: 60_000 });
    await toggle.click();
    await play(page);
    const across = await quarters(page, 8);
    expect(across[0]!.left - across[0]!.right, 'it begins on the left').toBeGreaterThan(6);
    expect(across[3]!.right - across[3]!.left, 'and ends on the right').toBeGreaterThan(6);
    await loops.getByTestId('crossfade-slider').fill('0.95');
    await expect.poll(async () => { const at = (await quarters(page, 8))[2]!; return at.left - at.right; }, { message: 'later than before', timeout: 60_000 }).toBeGreaterThan(1);
    await undo(page);
    await expect.poll(async () => { const at = (await quarters(page, 8))[2]!; return at.right - at.left; }, { message: 'as before', timeout: 60_000 }).toBeGreaterThan(1);
    await play(page);

    // What is left, at once: the board is empty then. Each of them is one Undo step, so three take back the three.
    await toggle.click();
    await loops.getByTestId(`${P}-create-all`).click();
    await expect(toggle).toContainText('5/5', { timeout: 90_000 });
    await page.waitForTimeout(2500);
    for (const left of ['4/5', '3/5', '2/5']) {
      await undo(page);
      await expect(toggle, 'one Undo').toContainText(left);
    }
    await expect.poll(() => board(loops, P)).toHaveLength(3);
    await loops.getByTestId(`${P}-create-all`).click();
    await expect(toggle).toContainText('5/5', { timeout: 90_000 });
    await expect(loops.getByTestId(`${P}-empty`)).toBeVisible();
    await page.screenshot({ path: info.outputPath('empty.png') });
    await toggle.click();
    await expect(fades).toHaveCount(3);
    await expect(loops.getByTestId('crossfade-track-row')).toHaveCount(1);
    await page.screenshot({ path: info.outputPath('rows.png') });
    // A fade moved: it is heard longer, and its place is kept over a reload of the page.
    const voice = fades.filter({ hasText: 'Voice 120bpm.wav' });
    await loops.getByTestId('crossfade-delete-button').click();
    await page.getByTestId('crossfade-delete-confirm-cancel').click();
    await expect(loops.getByTestId('crossfade-track-row'), 'kept after Cancel').toHaveCount(1);
    await loops.getByTestId('crossfade-delete-button').click();
    await page.getByTestId('crossfade-delete-confirm-confirm').click();
    await expect(loops.getByTestId('crossfade-track-row')).toHaveCount(0);
    await voice.getByTitle('Solo').click();
    await play(page);
    const early = (await quarters(page, 8))[2]!.left;
    await voice.getByTestId('fade-slider').fill('0.95');
    await expect.poll(async () => (await quarters(page, 8))[2]!.left - early, { message: 'later', timeout: 60_000 }).toBeGreaterThan(2);
    await play(page);
    await ownLibrary(page, info.outputPath('library'), 'instruments'); // without one the panel offers only to get one
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'samples');
    await expect(voice.getByTestId('fade-slider')).toHaveValue('0.95');
    await silent(page);
    // The boards of two panels with nothing to bridge: opened and left.
    for (const id of ['instruments', 'pads']) {
      await openPanel(page, id);
      const view = page.getByTestId(`accordion-section-${id}`).getByTestId(`${id}-view-toggle`), was = await view.getAttribute('title');
      await view.click();
      await expect(view, id).not.toHaveAttribute('title', was!);
      await view.click();
      await expect(view, id).toHaveAttribute('title', was!);
    }
  });

  test('Synths and Bass: a bridge the model writes, stopped and made; a bass that goes as a group, mute, alone, moved and deleted', async ({ page, electronApp }, info) => {
    const service = await accountService(electronApp);
    try {
      const transition = await bridged(page, async (sceneId, side) => {
        for (const [plugin, name] of [[SYNTH, 'Lead'], [SYNTH, 'Pad']] as const) {
          const { id } = await panel(page, plugin, sceneId, 'createTrack', { name: `${side} ${name}`, role: 'lead', loadSynth: true }) as { id: string };
          await panel(page, plugin, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 8 }, (_, i) => ({ pitch: 60, startBeat: i * 2, durationBeats: 2, velocity: 100 })) });
        }
        // A bassline, as a musician makes one.
        await openPanel(page, 'bass');
        const bass = page.getByTestId('accordion-section-bass');
        await bass.getByTestId('add-bass-track-button').click();
        await bass.getByTestId('sdk-prompt-input').first().fill(`${side} bass`);
        await bass.getByTestId('sdk-generate-button').first().click();
        await expect.poll(async () => (await panel(page, BASS, sceneId, 'getPluginTracks') as unknown[]).length, { timeout: 30_000 }).toBeGreaterThan(0);
        await expect.poll(async () => JSON.stringify(await tool(page, 'sas_inspect_scene', { sceneId, nonce: Math.random() })), { timeout: 30_000 }).toMatch(/"clipId":"[^"]/);
        await page.waitForTimeout(3000);
      });
      const synths = page.getByTestId('accordion-section-synths');
      const S = 'synth-transition-designer';
      const toggle = synths.getByTestId('synth-view-toggle');
      await openPanel(page, 'synths');
      await expect(toggle).toContainText('0/4');
      if (!await synths.getByTestId(`${S}-create-0`).isVisible()) await toggle.click();
      await expect.poll(() => board(synths, S)).toEqual(['From Lead | Crossfade | To Lead', 'From Pad | Crossfade | To Pad']);
      const go = service.hold();
      await synths.getByTestId(`${S}-create-0`).click();
      await synths.getByTitle('Stop. Nothing is added to the scene.').click();
      await expect(synths.getByTestId(`${S}-create-0`)).toBeVisible();
      await synths.getByTestId(`${S}-create-all`).click();
      await expect(synths.getByTestId(`${S}-creating-count`)).toContainText('2');
      await synths.getByTestId(`${S}-stop-all`).click();
      await expect(synths.getByTestId(`${S}-create-1`)).toBeVisible();
      go();
      await page.waitForTimeout(1500);
      await expect(toggle, 'nothing was added').toContainText('0/4');
      await synths.getByTestId(`${S}-create-0`).click();
      await expect(toggle).toContainText('2/4', { timeout: 60_000 });
      await synths.locator(`[data-testid^="${S}-origin-cell-"]`).first().hover();
      await synths.getByTestId(`${S}-origin-insert-gap-0`).click();
      await expect.poll(() => board(synths, S)).toEqual(['gap | Fade in | To Pad', 'From Pad | Fade out | gap']);
      await synths.getByTestId(`${S}-create-all`).click();
      await expect(toggle).toContainText('4/4', { timeout: 60_000 });
      await toggle.click();
      await expect(synths.getByTestId('crossfade-track-row')).toHaveCount(1);
      await expect(synths.getByTestId('fade-track-row')).toHaveCount(2);
      await page.screenshot({ path: info.outputPath('synths.png') });
      await play(page);
      await expect.poll(() => master(page), { message: 'the bridge is heard' }).toBeGreaterThan(-45);
      await synths.getByTestId('fade-delete-button').first().click();
      await page.getByTestId('fade-delete-confirm-confirm').click();
      await expect(synths.getByTestId('fade-track-row')).toHaveCount(1);
      await undo(page);
      await expect(synths.getByTestId('fade-track-row'), 'one Undo').toHaveCount(2);

      await synths.getByTestId('bus-mute-button').click();
      await silent(page, 'the synths are mute');
      await openPanel(page, 'bass');
      const bass = page.getByTestId('accordion-section-bass');
      const B = 'bass-transition-designer';
      if (!await bass.getByTestId(`${B}-create-0`).isVisible()) await bass.getByTestId('bass-view-toggle').click();
      await page.screenshot({ path: info.outputPath('bass-board.png') });
      await bass.getByTestId(`${B}-create-0`).click();
      await expect(bass.getByTestId('bass-view-toggle')).toContainText('1/2', { timeout: 60_000 });
      await undo(page);
      await expect(bass.getByTestId('bass-view-toggle'), 'one Undo').toContainText('0/2');
      await expect.poll(async () => (await panel(page, BASS, transition, 'getPluginTracks') as unknown[]).length).toBe(0);
      await bass.getByTestId(`${B}-create-0`).click();
      await expect(bass.getByTestId('bass-view-toggle')).toContainText('1/2', { timeout: 60_000 });
      await bass.getByTestId('bass-view-toggle').click();
      const group = bass.getByTestId('group-fade-track-row');
      await expect(group).toHaveCount(1);
      await page.screenshot({ path: info.outputPath('bass.png') });
      await expect.poll(() => master(page), { message: 'the bass is heard' }).toBeGreaterThan(-45);
      await group.getByTestId('group-fade-mute-button').click();
      await silent(page, 'the group is mute');
      await group.getByTestId('group-fade-mute-button').click();
      await group.getByTestId('group-fade-solo-button').click();
      await expect.poll(() => master(page), { message: 'alone' }).toBeGreaterThan(-45);
      await group.getByTestId('group-fade-solo-button').click();
      const third = (await quarters(page, 8))[1]!.left;
      await group.getByTestId('group-fade-slider').fill('0.05');
      await expect.poll(async () => (await quarters(page, 8))[1]!.left - third, { message: 'gone earlier', timeout: 60_000 }).toBeLessThan(-2);
      await group.getByTestId('group-fade-delete-button').click();
      await page.getByTestId('group-fade-delete-confirm-confirm').click();
      await expect(group).toHaveCount(0);
      await silent(page, 'deleted');
      await undo(page);
      await expect(group, 'one Undo brings the group back').toHaveCount(1);
    } finally {
      expect.soft(service.refused).toEqual([]);
      await service.close();
    }
  });
});
