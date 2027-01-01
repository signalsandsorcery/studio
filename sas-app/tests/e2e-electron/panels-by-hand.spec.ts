import { readFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { unzip } from '../flows/midi-files';
import { pull } from '../flows/mixer';
import { apiReady, openPanel } from '../flows/studio-page';
import { accountService } from './account-service';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, master, ownLibrary, play, silent, type Studio, tool } from './tones';

/**
 * Every panel that makes a part from a description, by hand: an empty one gets its first layer, a description and a
 * press make the part, and then each button of the panel, of the layer and of a track is pressed and judged by what is
 * heard. Drums and instruments play four tones of our own, imported first. Our own server stands for the account and its model, so this says nothing about how good a model's notes are.
 */

interface Panel {
  section: string;
  /** The button of an empty panel, where it has one, and the button in its head. */
  first?: string; add: string;
  /** What a new track is called, and how many voices there are with the choices below. */
  label: string; voices: number;
  prompt: string; generate: string;
  /** The choices of the layer's form, by the control's name. */
  choices: Record<string, string>;
  /** A layer of several voices has a Mute, a Solo and a Delete of its own. */
  group?: { mute: string; solo: string; remove: string };
  /** What a copy of its first track is called, where a track can be copied. */
  copy?: string;
  /** Sounds of our own to choose from: this kind of library. */
  library?: 'drums' | 'instruments';
  /** The buttons that bring another sound, and whether the panel writes its notes to files. */
  dice: string[]; files: boolean;
}
const byId = (name: string): string => `[data-testid="${name}"]`;
const DICE = ['sdk-shuffle-button', 'sdk-shuffle-similar-button'];
const PANELS: Panel[] = [
  { section: 'synths', first: '+ New Synth Layer', add: 'add-synth-track-button', label: 'Synth', voices: 1, prompt: byId('sdk-prompt-input'), generate: byId('sdk-generate-button'), choices: {}, copy: 'Synth 1-copy', dice: DICE, files: true },
  { section: 'bass', first: '+ New Bass Layer', add: 'add-bass-track-button', label: 'Bass', voices: 1, prompt: `${byId('sdk-prompt-input')}, [data-testid^="bass-group-prompt-"]`, generate: `${byId('sdk-generate-button')}, [data-testid^="bass-group-generate-"]`, choices: {}, group: { mute: 'Mute all voices', solo: 'Solo all voices', remove: 'Delete the bassline (all voices)' }, copy: 'Bass 2', dice: DICE, files: true },
  { section: 'arp', first: '+ New Arp Layer', add: 'add-arp-track-button', label: 'Arp', voices: 3, prompt: byId('arp-group-prompt'), generate: byId('arp-generate'), choices: { 'arp-voice-count': '3', 'arp-rate': '1/8', 'arp-split': 'horizontal' }, group: { mute: 'Mute group', solo: 'Solo group', remove: 'Delete arp' }, dice: DICE, files: true },
  { section: 'ensemble', first: '+ New Ensemble Layer', add: 'add-ensemble-track-button', label: 'Ensemble', voices: 3, prompt: byId('ensemble-group-prompt'), generate: byId('ensemble-generate'), choices: { 'ensemble-instrumentation': 'strings', 'ensemble-voice-count': '3', 'ensemble-style': 'chorale' }, group: { mute: 'Mute group', solo: 'Solo group', remove: 'Delete ensemble' }, dice: DICE, files: true },
  { section: 'pads', first: '+ New Pad Layer', add: 'add-pads-track-button', label: 'Pad', voices: 3, prompt: byId('pad-group-prompt'), generate: byId('pad-generate'), choices: { 'pad-voice-count': '3', 'pad-duration': 'half', 'pad-voicing': 'partial', 'pad-rests': 'sparse' }, group: { mute: 'Mute group', solo: 'Solo group', remove: 'Delete pads' }, dice: DICE, files: true },
  { section: 'drums', add: 'add-drum-track-button', label: 'Drums', voices: 1, prompt: byId('sdk-prompt-input'), generate: byId('sdk-generate-button'), choices: {}, copy: 'Drums 1-copy', library: 'drums', dice: ['sdk-shuffle-button'], files: true },
  { section: 'instruments', add: 'add-instrument-track-button', label: 'Instrument', voices: 1, prompt: byId('sdk-prompt-input'), generate: byId('sdk-generate-button'), choices: {}, copy: 'Instrument 1-copy', library: 'instruments', dice: ['sdk-shuffle-button'], files: false },
  { section: 'text2voice', first: '+ New Text2Voice Layer', add: 'add-text2voice-track-button', label: 'Voice', voices: 3, prompt: byId('text2voice-text'), generate: byId('text2voice-generate'), choices: { 'text2voice-voice-count': '3' }, group: { mute: 'Mute group', solo: 'Solo group', remove: 'Delete reading' }, dice: [], files: false },
];

/** The loudest moment of some seconds, a whole turn of the scene by default: a voice of a layer may rest for bars. */
const loud = async (page: Page, seconds = 8): Promise<number> => {
  let loudest = -120;
  await page.waitForTimeout(700); // the change itself is on its way
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await page.waitForTimeout(40)) loudest = Math.max(loudest, await master(page));
  return loudest;
};
const audible = (page: Page, what: string): Promise<void> => expect.poll(() => master(page), { message: what, timeout: 20_000, intervals: [50] }).toBeGreaterThan(-45);

test.describe('Each generator panel by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  for (const { section, first, add, label, voices, prompt, generate, choices, group, copy, library, dice, files } of PANELS) {
    test(`${label}: from an empty panel to a part, and every button of it is heard`, async ({ page, electronApp }, info) => {
      test.skip(section === 'text2voice' && process.platform === 'linux', 'Linux has no speech of its own: Studio says so, and makes no voice');
      const service = await accountService(electronApp);
      const zip = info.outputPath('parts.zip');
      await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog; }, zip);
      try {
        await allow(electronApp);
        await compose(page, (name) => info.outputPath(name), []);
        if (library) await ownLibrary(page, info.outputPath('sounds'), library);
        if (section === 'text2voice') await tool(page, 'plugin_enable', { pluginId: '@signalsandsorcery/text2voice-generator' });
        if (library || section === 'text2voice') { await page.reload(); await apiReady(page); }
        await openPanel(page, section);
        const panel = page.getByTestId(`accordion-section-${section}`);
        const rows = panel.getByTestId('sdk-track-row-wrapper');
        const pressed = (button: Locator, on: boolean): Promise<void> => expect(button).toHaveAttribute('aria-pressed', String(on));
        const agree = (): Promise<void> => page.locator('[data-testid$="-modal"]').last().getByRole('button', { name: /^(Delete|Remove)/ }).click();
        const undo = async (): Promise<void> => {
          const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
          expect(undone, undone.error).toMatchObject({ ok: true });
        };
        const names = (): Promise<string[]> => rows.evaluateAll((all) => all.map((row) => row.querySelector('[data-testid="sdk-mute-button"]')!.getAttribute('aria-label')!.replace('Mute ', '')));

        // An empty panel, the choices of the form, and the part.
        await (first ? panel.getByRole('button', { name: first, exact: true }) : panel.getByTestId(add)).click();
        await expect(rows).toHaveCount(1);
        for (const [control, value] of Object.entries(choices)) {
          await panel.getByTestId(control).selectOption(value);
          await expect(panel.getByTestId(control)).toHaveValue(value);
        }
        await panel.locator(prompt).first().fill('a calm line');
        await panel.locator(generate).first().click();
        await expect(rows).toHaveCount(voices, { timeout: 30_000 });
        await expect(panel.locator(generate).first(), 'it is made').toBeEnabled({ timeout: 60_000 });
        expect(await names(), 'each track has a name a person can read').toEqual(Array.from({ length: voices }, (_, i) => `${label} ${i + 1}`));
        await page.screenshot({ path: info.outputPath('made.png') });
        await play(page);
        await audible(page, 'the part is heard');

        // The layer's own Mute and Solo.
        if (group) {
          await panel.getByTitle(group.mute).click();
          await silent(page, 'the whole layer is mute');
          await panel.getByTitle(group.mute).click();
          await audible(page, 'and comes back');
          await panel.getByTitle(group.solo).click();
          for (const solo of await rows.getByTestId('sdk-solo-button').all()) await pressed(solo, true);
          await panel.getByTitle(group.solo).click();
          for (const solo of await rows.getByTestId('sdk-solo-button').all()) await pressed(solo, false);
          await panel.getByTestId('sdk-group-collapse').click();
          await expect(rows.last(), 'folded').toBeHidden();
          await panel.getByTestId('sdk-group-collapse').click();
          await expect(rows.last()).toBeVisible();
          const together = panel.getByTestId(`${section}-link-sounds`);
          if (await together.count()) {
            await together.click();
            await expect(together, 'a sound goes to every voice').toHaveAttribute('title', /^Apply All is ON/);
            await together.click();
            await expect(together).toHaveAttribute('title', /^Apply All —/);
          }
        }
        // A track's Mute, one after the other, and its Solo.
        for (const mute of await rows.getByTestId('sdk-mute-button').all()) { await mute.click(); await pressed(mute, true); }
        await silent(page, 'every track is mute');
        for (const mute of await rows.getByTestId('sdk-mute-button').all()) { await mute.click(); await pressed(mute, false); }
        const row = rows.first();
        await row.getByTestId('sdk-solo-button').click();
        await pressed(row.getByTestId('sdk-solo-button'), true);
        await audible(page, 'one track alone');

        // Its volume, and the panel's: a pull to the left is quieter, to the end is silence.
        const before = await loud(page);
        await pull(page, row.getByLabel(`Volume of ${label} 1`), 0.4);
        expect(await loud(page), 'the track is quieter').toBeLessThan(before - 6);
        await pull(page, row.getByLabel(`Volume of ${label} 1`), 0.75);
        await row.getByTestId('sdk-solo-button').click();
        await audible(page, 'all of them again');
        await pull(page, panel.getByLabel('Panel volume'), 0);
        await silent(page, 'the panel is turned down');
        await pull(page, panel.getByLabel('Panel volume'), 0.75);
        await audible(page, 'and up');
        await panel.getByTestId('bus-mute-button').click();
        await silent(page, 'the panel is mute');
        await panel.getByTestId('bus-mute-button').click();
        await panel.getByTestId('bus-solo-button').click();
        await pressed(panel.getByTestId('bus-solo-button'), true);
        await audible(page, 'the panel alone');
        await panel.getByTestId('bus-solo-button').click();
        await pressed(panel.getByTestId('bus-solo-button'), false);

        // Its sound: the dice, the next of kin, and the two drawers.
        const badge = row.getByTestId('sdk-active-preset-badge').first();
        for (const button of dice) {
          const was = await badge.count() ? await badge.textContent() : '';
          await row.getByTestId(button).click();
          await expect.poll(async () => await badge.count() ? badge.textContent() : was, { message: `${button}: another sound`, timeout: 20_000 }).not.toBe(was);
        }
        await row.getByTestId('sdk-fx-button').click();
        await expect(row.getByTestId('sdk-drawer-fx')).toBeVisible();
        if (dice.length) await row.getByTestId('sdk-plugin-button').click();
        else await row.getByTestId('sdk-fx-button').click();
        await expect(row.getByTestId('sdk-drawer-fx')).toBeHidden();
        await audible(page, 'the new sound is heard');

        // Frozen, it plays its stem; the button that froze it gives it back.
        const freeze = row.getByTestId('sdk-track-freeze-badge');
        await freeze.click();
        await expect(freeze).toHaveAttribute('title', /^Frozen/, { timeout: 60_000 });
        await play(page); // a stem is written while nothing plays
        await audible(page, 'the stems are heard');
        await freeze.click();
        await expect(freeze).not.toHaveAttribute('title', /^(Frozen|Rendering|Unfreezing)/, { timeout: 30_000 });

        // The notes as files, one for each track.
        if (files) {
          await panel.getByTestId('export-midi-tracks-button').click();
          await expect.poll(() => { try { return [...unzip(readFileSync(zip)).keys()].sort(); } catch { return []; } }, 'a file for each track')
            .toEqual((await names()).map((name) => `${name.replace(' ', '_')}.mid`).sort());
        }

        if (copy) {
          await row.getByTestId('sdk-copy-button').click();
          await expect(rows).toHaveCount(voices + 1, { timeout: 20_000 });
          expect(await names()).toContain(copy);
        }
        const count = await rows.count();
        // One track goes and comes back; then the whole layer.
        await rows.last().getByTestId('sdk-delete-button').click();
        await agree();
        await expect(rows).toHaveCount(count - 1);
        await undo();
        await expect(rows, 'Undo brings the track back').toHaveCount(count);
        if (group) {
          await panel.getByTitle(group.remove).click();
          await page.locator('[data-testid$="-modal"]').last().getByRole('button', { name: 'Cancel' }).click();
          await expect(rows, 'nothing goes after Cancel').toHaveCount(count);
          await panel.getByTitle(group.remove).click();
          await agree();
          await expect(rows, 'the whole layer goes').toHaveCount(0);
          await undo();
          await expect(rows, 'Undo brings the layer back').toHaveCount(count);
        }
        // The other button that adds a layer, beside the panel's name.
        await panel.getByTestId(add).click();
        await expect(rows).toHaveCount(count + 1);
        expect((await names()).filter((name) => name !== copy && !new RegExp(`^${label} \\d+$`).test(name)), 'no raw names').toEqual([]);
        await tool(page, 'dsl_stop', {});
        await silent(page, 'stopped');
      } finally {
        console.log('REFUSED', JSON.stringify(service.refused));
        await service.close();
      }
    });
  }
});
