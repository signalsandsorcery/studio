import { writeFileSync } from 'node:fs';
import { openPanel, apiReady } from '../flows/studio-page';
import { accountService } from './account-service';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, master, panel as asked, PARTS, play, tool } from './tones';

/** Every choice of a Text2Voice layer, by hand: what it changes in the form, what the next press of Sing will do, and that it is kept. */
test.describe('The form of a sung layer, by hand, in a disposable desktop profile', () => {
  test.skip(!isolated || process.platform === 'linux', 'Linux has no speech of its own: Studio says so, and makes no voice');
  test.setTimeout(240_000);

  test('a style sets the others, each choice says what Sing will do next, and all of it is there after a reload', async ({ page, electronApp }, info) => {
    const service = await accountService(electronApp);
    try {
      await allow(electronApp);
      const { sceneId } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
      await tool(page, 'plugin_enable', { pluginId: '@signalsandsorcery/text2voice-generator' });
      await page.reload();
      await apiReady(page);
      await openPanel(page, 'text2voice');
      const panel = page.getByTestId('accordion-section-text2voice');
      const at = (name: string) => panel.getByTestId(`text2voice-${name}`);
      const next = at('next');
      await panel.getByRole('button', { name: '+ New Text2Voice Layer', exact: true }).click();
      await at('text').fill('a calm line');
      await expect(next).toHaveText('Next: new music + new words');
      await at('generate').click();
      await expect(at('generate'), 'it is sung').toBeEnabled({ timeout: 60_000 });
      await expect(next, 'nothing was changed since').toHaveText('Next: re-render voices only');

      // Other words, and other music after a second thought: each makes only its own half.
      const kept = async () => JSON.stringify(await asked(page, '@signalsandsorcery/text2voice-generator', sceneId, 'getAllSceneData', sceneId));
      await at('new-words').click();
      await expect(at('generate')).toBeEnabled({ timeout: 60_000 });
      await expect(at('text')).toHaveValue('a calm line');
      const before = await kept();
      await at('new-melody').click();
      await page.locator('[data-testid^="text2voice-group-regenerate-confirm-"][data-testid$="-cancel"]').click();
      expect(await kept(), 'Cancel keeps the melody').toBe(before);
      await at('new-melody').click();
      await page.locator('[data-testid^="text2voice-group-regenerate-confirm-"][data-testid$="-confirm"]').click();
      await expect.poll(kept, { message: 'another melody', timeout: 60_000 }).not.toBe(before);
      await expect(at('generate')).toBeEnabled({ timeout: 60_000 });
      await expect(next).toHaveText('Next: re-render voices only');

      // A style sets harmony, delivery, character and pace; a change of one of them makes it one's own.
      const four = async () => Promise.all(['harmony', 'delivery', 'character', 'pace'].map((name) => at(name).inputValue()));
      const styles: string[] = [];
      for (const style of ['choir', 'ballad', 'chant', 'tagteam', 'trap', 'sprechgesang']) {
        await at('style').selectOption(style);
        await expect(at('style')).toHaveValue(style);
        styles.push(JSON.stringify(await four()));
      }
      expect(new Set(styles).size, 'six styles, each of its own').toBe(6);
      await at('style').selectOption('ballad');
      const [, , character] = await four();
      await at('character').selectOption(character === 'ghost' ? 'machine' : 'ghost');
      await expect(at('style'), 'no longer the ballad').toHaveValue('');
      await expect(at('style').locator('option').first()).toHaveText('Custom');
      const chosen: Record<string, string> = { harmony: 'unison', delivery: 'canon', character: 'machine', pace: '1', rhyme: 'AABB' };
      for (const [name, value] of Object.entries(chosen)) {
        await at(name).selectOption(value);
        await expect(at(name)).toHaveValue(value);
      }
      const voice = await at('tts-voice').locator('option').nth(1).getAttribute('value');
      await at('tts-voice').selectOption(voice!);
      await at('realism').focus();
      await page.keyboard.press('End');
      await expect(at('realism')).toHaveValue('1');
      await expect(next, 'the melody and the words stay').toHaveText('Next: re-render voices only');

      // A track of the song as the tune: it is read, and a harmony that is made together with its tune cannot be chosen.
      const source = at('melody-source'), tune = await source.locator('option', { hasText: 'Sing: ' }).first().getAttribute('value');
      await source.selectOption(tune!);
      await expect(next).toHaveText('Next: read the track + fit words');
      await expect(at('harmony').locator('option[value="choral"]')).toBeDisabled();
      await source.selectOption('');
      await expect(at('harmony').locator('option[value="choral"]')).toBeEnabled();

      // The words of the whole song, and back to those of this scene.
      await at('view-song').click();
      await expect(panel.getByText("Lyrics — this scene's section of the song")).toBeVisible();
      await at('view-scene').click();
      await expect(panel.getByText('Lyrics — what gets sung')).toBeVisible();
      await expect(at('text'), "the scene's own words").toHaveValue('a calm line');
      await at('topic').fill('the sea at night');
      await at('topic').blur();

      // Words of one's own as a background for what is written, and the list of voices that could be loaded.
      await at('lyric-context-toggle').click();
      await at('lyric-paste').fill('salt and stars');
      await at('lyric-name').fill('My notebook');
      await at('lyric-add').click();
      await expect(at('lyric-context-body')).toContainText('My notebook');
      await panel.locator('[data-testid^="text2voice-lyric-remove-"]').click();
      await expect(at('lyric-context-body')).not.toContainText('My notebook');
      writeFileSync(info.outputPath('Harbour.txt'), 'The harbour sleeps.');
      await electronApp.evaluate(({ dialog }, picked) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
      }, info.outputPath('Harbour.txt'));
      await at('lyric-choose-file').click();
      await expect(at('lyric-context-body')).toContainText('Harbour');
      await at('voice-manager-toggle').click();
      await expect(panel.locator('[data-testid^="text2voice-install-"]').first(), 'offered, not loaded').toBeVisible();
      await at('voice-manager-toggle').click();
      await expect(at('voice-manager')).toHaveCount(0);

      await page.waitForTimeout(1000);
      await page.reload();
      await apiReady(page);
      await openPanel(page, 'text2voice');
      for (const [name, value] of Object.entries({ ...chosen, 'tts-voice': voice!, realism: '1', topic: 'the sea at night', text: 'a calm line', 'melody-source': '' })) await expect(at(name), name).toHaveValue(value);

      // Sung again as chosen, alone.
      await at('generate').click();
      await expect(at('generate')).toBeEnabled({ timeout: 60_000 });
      await panel.getByTitle('Solo group').click();
      await play(page);
      await expect.poll(() => master(page), { message: 'it is heard', timeout: 20_000, intervals: [50] }).toBeGreaterThan(-45);
    } finally {
      expect.soft(service.refused).toEqual([]);
      await service.close();
    }
  });
});
