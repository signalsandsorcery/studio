import { writeFileSync } from 'node:fs';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { pull } from '../flows/mixer';
import { apiReady, openPanel } from '../flows/studio-page';
import { accountService } from './account-service';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, master, play, silent, tone, tool, type Studio } from './tones';

/** The panels that play sound files, by hand: Stems, Prompt to audio, Loops and Mix Assets. The audio service is our own, and answers with a tone. */

const audible = (page: Page, what: string): Promise<void> => expect.poll(() => master(page), { message: what, timeout: 30_000, intervals: [50] }).toBeGreaterThan(-45);
/** The reading in the middle of three seconds of a steady tone. */
const level = async (page: Page): Promise<number> => {
  const readings: number[] = [];
  await page.waitForTimeout(1200);
  for (const end = Date.now() + 3000; Date.now() < end; await page.waitForTimeout(40)) readings.push(await master(page));
  return readings.sort((a, b) => a - b)[readings.length >> 1]!;
};
const undo = async (page: Page): Promise<void> => {
  const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
  expect(undone, undone.error).toMatchObject({ ok: true });
};
/** Whatever is picked from the disk from now on. */
const pick = (app: ElectronApplication, ...files: string[]): Promise<void> => app.evaluate(({ dialog }, filePaths) => {
  dialog.showOpenDialog = (async () => ({ canceled: false, filePaths })) as typeof dialog.showOpenDialog;
}, files);
async function panelOf(page: Page, app: ElectronApplication, file: (name: string) => string, section: string, plugin?: string): Promise<Locator> {
  await allow(app);
  await compose(page, file, []);
  if (plugin) await tool(page, 'plugin_enable', { pluginId: `@signalsandsorcery/${plugin}` });
  await page.reload();
  await apiReady(page);
  await openPanel(page, section);
  return page.getByTestId(`accordion-section-${section}`);
}

test.describe('Each audio panel by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('Stems: a description becomes sound at a tempo between two whole ones; mixed, trimmed, moved and deleted', async ({ page, electronApp }, info) => {
    const service = await accountService(electronApp);
    try {
      const panel = await panelOf(page, electronApp, (name) => info.outputPath(name), 'audio', 'stems');
      await tool(page, 'dsl_set_tempo', { bpm: 92.5 });
      await expect(page.getByText('C major · 92.5 BPM').first(), 'a tool\'s tempo is shown').toBeVisible();
      await panel.getByTestId('add-audio-track-button').click();
      await expect(panel.getByTitle('Audio 1'), 'a name a person can read').toBeVisible();
      await expect(panel.getByTestId('trim-edit-button')).toBeDisabled();
      await panel.getByTestId('audio-description-input').fill('a warm hum');
      await panel.getByTestId('audio-generate-button').click();
      await expect(panel.getByTestId('trim-edit-button')).toBeEnabled({ timeout: 60_000 });
      expect(service.sounds).toEqual([expect.objectContaining({ bpm: 93, description: 'a warm hum', bar_count: 4 })]);
      await page.screenshot({ path: info.outputPath('made.png') });
      await play(page);
      await audible(page, 'the hum is heard');

      await panel.getByTestId('audio-mute-button').click();
      await silent(page, 'mute');
      await panel.getByTestId('audio-mute-button').click();
      await panel.getByTestId('audio-solo-button').click();
      await audible(page, 'alone');
      await expect(panel.getByTestId('audio-solo-button')).toHaveAttribute('title', 'Unsolo track');
      await panel.getByTestId('audio-solo-button').click();
      const before = await level(page);
      await pull(page, panel.getByTestId('audio-section').getByLabel(/^Volume/), 0.4);
      expect(await level(page), 'quieter').toBeLessThan(before - 6);
      await pull(page, panel.getByTestId('audio-section').getByLabel(/^Volume/), 0.75);

      await panel.getByTestId('fx-button').click();
      await expect(panel.getByTestId('fx-drawer')).toBeVisible();
      await panel.getByTestId('fx-button').click();
      await expect(panel.getByTestId('fx-drawer')).toHaveCount(0);

      // Its beat one is put later, and back.
      const align = panel.getByTestId('offset-scrubber-track');
      await align.scrollIntoViewIfNeeded();
      const beats = (await align.boundingBox())!;
      await page.mouse.click(beats.x + beats.width * 0.75, beats.y + beats.height / 2);
      await expect(align).not.toHaveAttribute('aria-valuenow', '0');
      await panel.getByTestId('offset-scrubber-reset').click();
      await expect(align).toHaveAttribute('aria-valuenow', '0');
      await expect(panel.getByTestId('offset-scrubber-reset')).toBeDisabled();

      // Trim: the window is dragged to a later place of the recording, and committed.
      await panel.getByTestId('trim-edit-button').click();
      const readout = panel.getByTestId('trim-editor-readout');
      const was = await readout.textContent();
      const box = (await panel.getByTestId('trim-editor-track').boundingBox())!;
      const frame = (await panel.getByTestId('trim-editor-canvas').boundingBox())!;
      await page.mouse.move(frame.x + box.width * 0.1, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(frame.x + box.width * 0.4, box.y + box.height / 2, { steps: 5 });
      await page.mouse.up();
      await expect(readout, 'another part of the recording').not.toHaveText(was!);
      await panel.getByTestId('trim-editor-commit').click();
      await expect(panel.getByTestId('trim-editor-error')).toHaveCount(0);
      await expect(panel.getByTestId('trim-editor-commit')).toBeEnabled({ timeout: 30_000 });
      await audible(page, 'the other part is heard');
      // Dragged once more, and Reset takes it back to the part that is heard.
      const taken = await readout.textContent();
      await page.mouse.move(frame.x + box.width * 0.4, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(frame.x + box.width * 0.2, box.y + box.height / 2, { steps: 5 });
      await page.mouse.up();
      await expect(readout).not.toHaveText(taken!);
      await panel.getByTestId('trim-editor-reset').click();
      await expect(readout).toHaveText(taken!);

      // Made again, and deleted after a second thought.
      await panel.getByTestId('audio-generate-button').click();
      await expect.poll(() => service.sounds.length).toBe(2);
      await expect(panel.getByTestId('audio-mute-button')).toBeEnabled({ timeout: 60_000 });
      await panel.getByTestId('audio-delete-button').click();
      await page.getByTestId('audio-delete-confirm-cancel').click();
      await expect(panel.getByTestId('audio-description-input')).toHaveCount(1);
      await panel.getByTestId('audio-delete-button').click();
      await page.getByTestId('audio-delete-confirm-confirm').click();
      await expect(panel.getByTestId('audio-description-input')).toHaveCount(0);
      await silent(page, 'deleted');
      await undo(page);
      await expect(panel.getByTestId('audio-description-input'), 'Undo brings it back').toHaveCount(1);
    } finally {
      expect.soft(service.refused).toEqual([]);
      await service.close();
    }
  });

  test('Prompt to audio: a clip and a song, with what to avoid, each with a row of its own', async ({ page, electronApp }, info) => {
    const service = await accountService(electronApp);
    try {
      const panel = await panelOf(page, electronApp, (name) => info.outputPath(name), 'prompt2audio', 'prompt2audio');
      const rows = panel.locator('[data-testid^="prompt2audio-track-"]');
      await panel.getByTestId('prompt2audio-mode-clip').click();
      await panel.getByTestId('prompt2audio-prompt').fill('rain on a tin roof');
      await panel.getByTestId('prompt2audio-negative').fill('thunder');
      await panel.getByTestId('prompt2audio-generate').click();
      await expect(rows).toHaveCount(1, { timeout: 60_000 });
      await panel.getByTestId('prompt2audio-mode-song').click();
      await panel.getByTestId('prompt2audio-instrumental').uncheck();
      await panel.getByTestId('prompt2audio-negative').fill('');
      await panel.getByTestId('prompt2audio-prompt').fill('a sea shanty');
      await panel.getByTestId('prompt2audio-generate').click();
      await expect(rows).toHaveCount(2, { timeout: 60_000 });
      expect(service.sounds).toEqual([
        expect.objectContaining({ description: 'rain on a tin roof', negative_prompt: 'thunder' }),
        expect.objectContaining({ description: 'a sea shanty', generation: 'song', instrumental: false }),
      ]);
      expect(service.sounds[1]).not.toHaveProperty('negative_prompt');
      await page.screenshot({ path: info.outputPath('made.png') });

      await play(page);
      await audible(page, 'both are heard');
      const mutes = panel.getByRole('button', { name: /^Mute / });
      for (const mute of await mutes.all()) await mute.click();
      await silent(page, 'both are mute');
      for (const mute of await mutes.all()) await mute.click();
      await panel.getByRole('button', { name: /^Solo / }).first().click();
      await audible(page, 'one alone');
      await panel.getByRole('button', { name: /^Solo / }).first().click();
      await panel.getByRole('button', { name: /^Regenerate / }).first().click();
      await expect.poll(() => service.sounds.length, { message: 'made again' }).toBe(3);
      await expect(panel.getByRole('button', { name: /^Delete / }).first()).toBeEnabled({ timeout: 60_000 });
      await expect(rows, 'in its own row').toHaveCount(2);
      await panel.getByRole('button', { name: /^Delete / }).first().click();
      await expect(rows).toHaveCount(1);
      await undo(page);
      await expect(rows, 'Undo brings it back').toHaveCount(2);
    } finally {
      expect.soft(service.refused).toEqual([]);
      await service.close();
    }
  });

  test('Loops: from the disk and from the library, previewed, mixed, copied from another scene and deleted', async ({ page, electronApp }, info) => {
    const panel = await panelOf(page, electronApp, (name) => info.outputPath(name), 'samples');
    const rows = panel.getByTestId('sdk-track-row-wrapper');
    const loop = info.outputPath('Steady 120bpm.wav');
    writeFileSync(loop, tone(480, 0.1, 8));
    await pick(electronApp, loop);
    await panel.getByTestId('import-sample-button').click();
    await expect(rows).toHaveCount(1, { timeout: 30_000 });

    await panel.getByTestId('add-sample-button').click();
    const picker = page.getByTestId('sample-picker');
    await picker.getByTestId('sample-search-input').fill('nothing like it');
    await expect(picker.getByRole('button', { name: /Steady/ })).toHaveCount(0);
    await picker.getByTestId('sample-search-input').fill('steady');
    await picker.getByTestId('sample-preview-button').first().click();
    await audible(page, 'the preview, with nothing playing');
    await picker.getByTestId('sample-preview-button').first().click();
    await silent(page, 'the preview stops');
    await picker.getByRole('button', { name: /Steady/ }).last().click();
    await expect(rows, 'a second one from the library').toHaveCount(2, { timeout: 30_000 });
    if (await picker.count()) await panel.getByTestId('add-sample-button').click();
    await expect(picker).toHaveCount(0);

    await play(page);
    await audible(page, 'the loops are heard');
    for (const mute of await rows.getByTestId('sdk-mute-button').all()) await mute.click();
    await silent(page, 'mute');
    await rows.first().getByTestId('sdk-mute-button').click();
    await audible(page, 'the first is heard');
    await rows.last().getByTestId('sdk-solo-button').click();
    await silent(page, 'the mute one alone');
    await rows.last().getByTestId('sdk-solo-button').click();
    const before = await level(page);
    await pull(page, rows.first().getByLabel(/^Volume/), 0.4);
    expect(await level(page), 'quieter').toBeLessThan(before - 6);
    await panel.getByTestId('bus-mute-button').click();
    await silent(page, 'the panel is mute');
    await panel.getByTestId('bus-mute-button').click();
    await rows.first().getByTestId('sdk-fx-button').click();
    await expect(rows.first().getByTestId('sdk-track-drawer')).toBeVisible();
    await page.screenshot({ path: info.outputPath('mixed.png') });
    await rows.first().getByTestId('sdk-delete-button').click();
    await page.getByTestId('track-delete-confirm-confirm').click();
    await expect(rows).toHaveCount(1);
    await undo(page);
    await expect(rows, 'Undo brings it back').toHaveCount(2);

    const { sceneId } = await tool(page, 'scene_create', { name: 'Other' }) as { sceneId: string };
    await tool(page, 'scene_activate', { sceneId });
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F', genre: 'house' });
    await openPanel(page, 'samples');
    await expect(rows).toHaveCount(0);
    await panel.getByTestId('import-from-scene-loops-button').click();
    const list = page.getByTestId('loops-import-modal');
    await list.getByRole('button', { name: /^Mix/ }).click();
    await list.getByRole('button', { name: /Steady/ }).first().click({ timeout: 5000 });
    await expect(rows, 'copied from the first scene').toHaveCount(1, { timeout: 30_000 });
  });

  test('Mix Assets: each of the six is added, and its dice, lock, mute, place and delete do what they say', async ({ page, electronApp }, info) => {
    const panel = await panelOf(page, electronApp, (name) => info.outputPath(name), 'mix-assets', 'mix-assets');
    const row = (section: string): Locator => panel.getByTestId(section).locator('[data-testid^="mix-asset-row-"]');
    await play(page);
    for (const kind of ['hit', 'riser', 'shot'] as const) {
      await panel.getByTestId(`mix-assets-add-midi-${kind}`).click();
      await expect(row(`mix-assets-section-midi-${kind}`)).toHaveCount(1, { timeout: 30_000 });
      const file = info.outputPath(`My ${kind}.wav`);
      writeFileSync(file, tone(480, 0.1, 1));
      await pick(electronApp, file);
      await panel.getByTestId(`mix-assets-add-${kind}`).click();
      await panel.getByRole('button', { name: '✕', exact: true }).last().click();
      await panel.getByTestId(`mix-assets-add-${kind}`).click();
      await panel.getByRole('button', { name: 'Import audio…' }).click();
      await expect(row(`mix-assets-section-${kind}`)).toHaveCount(1, { timeout: 30_000 });
      await expect(row(`mix-assets-section-${kind}`)).toContainText(`My ${kind}`);
    }
    await page.screenshot({ path: info.outputPath('added.png') });
    await audible(page, 'they are heard in the scene');
    const all = panel.locator('[data-testid^="mix-asset-row-"]');
    await expect(all).toHaveCount(6);

    // A hit from a file and a hit of the synth take turns. That is no change to the project, so Undo and Redo know nothing of it.
    const steps = async (): Promise<unknown> => (await tool(page, 'project_document_read', { nonce: Math.random() }) as { undo: unknown }).undo;
    const turn = (): Promise<string[]> => all.evaluateAll((rows) => rows.filter((one) => one.textContent?.includes('●')).map((one) => one.getAttribute('data-testid')!));
    const made = await steps();
    await expect.poll(async () => (await turn()).length, { message: 'one of each kind' }).toBe(3);
    const now = await turn();
    await expect.poll(turn, { message: 'the next of each kind when the scene goes round', timeout: 20_000 }).not.toEqual(now);
    await expect.poll(async () => (await turn()).length, { message: 'still one of each' }).toBe(3);
    await play(page);
    await play(page);
    expect(await steps()).toEqual(made);
    await undo(page);
    await expect(all, 'one Undo takes the last row away').toHaveCount(5);
    await page.waitForTimeout(1500);
    await page.evaluate(() => (window as unknown as { electronAPI: { undo: { redo(): Promise<unknown> } } }).electronAPI.undo.redo());
    await expect(all, 'and Redo brings it back').toHaveCount(6);
    const mutes = all.getByRole('button', { name: 'M', exact: true });
    const muteAll = async (): Promise<void> => {
      for (const mute of await mutes.all()) if (await mute.getAttribute('title') === 'Mute') await mute.click();
      await expect(all.getByTitle('Unmute', { exact: true })).toHaveCount(6);
    };
    await muteAll();
    await silent(page, 'all are mute');
    const [hit, midiShot] = ['hit', 'midi-shot'].map((kind) => row(`mix-assets-section-${kind}`).first());
    await hit.getByTitle('Unmute', { exact: true }).click();
    await audible(page, 'the hit alone');
    await muteAll();

    await hit.getByTitle('Preview the sample').click();
    await audible(page, 'the preview');
    await expect.poll(() => level(page), { message: 'the preview ends', timeout: 15_000 }).toBeLessThan(-60);

    const first = await midiShot.innerText();
    const dice = midiShot.getByRole('button', { name: '🎲' });
    await dice.click();
    await expect.poll(() => midiShot.innerText(), { message: 'the dice find another sound', timeout: 30_000 }).not.toBe(first);
    await midiShot.getByTitle(/^Lock this sample/).click();
    await expect(dice).toBeDisabled();
    await midiShot.getByTitle(/^Locked: /).click();
    await expect(dice).toBeEnabled();
    await midiShot.getByRole('spinbutton').fill('2');
    await midiShot.getByRole('spinbutton').press('Enter');
    await expect(dice, 'the note is moved').toBeEnabled();
    await page.waitForTimeout(1000);
    await undo(page);
    await expect(midiShot.getByRole('spinbutton'), 'one Undo puts the shot back on the first beat').toHaveValue('0');
    await midiShot.getByTitle(/^Pick the sound/).click();
    await expect(panel.getByTestId('mix-assets-sound-drawer')).toContainText('Built-in synth');
    await expect(panel.getByTestId('mix-assets-sound-drawer').getByRole('button', { name: 'Edit sound' }), 'the built-in synth has no window').toHaveCount(0);
    await midiShot.getByTitle(/^Track FX/).click();
    await expect(panel.getByPlaceholder('Search FX...')).toBeVisible();
    await hit.getByTitle('Delete this asset track').click();
    await expect(row('mix-assets-section-hit')).toHaveCount(0);
    await undo(page);
    await expect(row('mix-assets-section-hit'), 'Undo brings it back').toHaveCount(1);
  });
});
