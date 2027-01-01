import { mkdirSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { apiReady, openPanel, project, SYNTH } from '../flows/studio-page';
import { accountService } from './account-service';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, heard, ownLibrary, panel as asked, PARTS, play, tone, tool } from './tones';

/** What one presses after the first choice: Cancel, Close, Reset, back to one, once more. And the words of a song, section by section. */
test.describe('Second thoughts, by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(240_000);

  test('a track: a part kept after Cancel, its drawer, frozen twice, and out of its group of alternatives', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId, ids } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    await openPanel(page, 'synths');
    const panel = page.getByTestId('accordion-section-synths'), rows = panel.getByTestId('sdk-track-row-wrapper'), row = rows.first();
    const notes = () => asked(page, SYNTH, sceneId, 'readMidiNotes', ids[0]!);
    const before = JSON.stringify(await notes());
    expect(before).toContain('"pitch":60');

    // Another part would replace this one: it is asked first, and Cancel keeps it.
    await row.getByTestId('sdk-prompt-input').fill('something else');
    await row.getByTestId('sdk-generate-button').click();
    await page.getByTestId('track-regenerate-confirm-cancel').click();
    await expect(page.getByTestId('track-regenerate-confirm')).toHaveCount(0);
    expect(JSON.stringify(await notes()), 'the part is kept').toBe(before);

    // The same for the whole scene.
    await openPanel(page, 'scenes');
    await page.locator('[data-testid$="-delete-btn"]').first().click();
    const scenes = (await project(page)).scenes.length;
    await page.getByTestId('scene-delete-confirm-cancel').click();
    expect((await project(page)).scenes, 'every scene is kept').toHaveLength(scenes);

    // The drawer: the grid of its notes, and its own Close.
    await openPanel(page, 'synths');
    await row.getByTestId('sdk-fx-button').click();
    await row.getByTestId('sdk-drawer-tab-edit').click();
    const snap = row.getByTestId('sdk-pr-snap'), grids = await snap.locator('option').evaluateAll((all) => all.map((one) => (one as HTMLOptionElement).value));
    expect(grids.length).toBeGreaterThan(2);
    for (const grid of grids) { await snap.selectOption(grid); await expect(snap).toHaveValue(grid); }
    await row.getByTestId('sdk-drawer-close').click();
    await expect(row.getByTestId('sdk-drawer-edit')).toHaveCount(0);

    // Two takes that take turns, and each on its own again.
    await row.getByTestId('sdk-copy-button').click();
    await expect(rows).toHaveCount(2);
    await row.getByTestId('sdk-fx-button').click();
    await row.getByTestId('sdk-drawer-tab-fx').click();
    await row.getByTestId('sdk-alt-picker').selectOption({ index: 1 });
    await row.getByTestId('sdk-alt-group').click();
    await expect(row.getByTestId('sdk-alt-section')).toContainText('Rotating with');
    await row.getByTestId('sdk-alt-ungroup').click();
    await expect(row.getByTestId('sdk-alt-picker')).toBeVisible();

    // Frozen: the other tabs lead to the one that gives it back, where it can also be written once more.
    await row.getByTestId('sdk-drawer-tab-freeze').click();
    await row.getByTestId('sdk-freeze-primary').click();
    const again = row.getByTestId('sdk-freeze-force');
    await expect(again).toBeVisible({ timeout: 60_000 });
    await row.getByTestId('sdk-drawer-tab-edit').click();
    await row.getByTestId('sdk-drawer-frozen-goto').click();
    await again.click();
    await expect(again).toBeEnabled({ timeout: 60_000 });
    await expect(row.getByTestId('sdk-freeze-status')).not.toContainText(/fail|error/i);
    await play(page);
    await heard(page);
    await row.getByTestId('sdk-freeze-primary').click();
    await expect(again).toHaveCount(0, { timeout: 30_000 });
  });

  test('the words of a song: a part for each section, a note for the writer, a voice for a section that has none', async ({ page }, info) => {
    const song = await arrangeSong(page, (name) => info.outputPath(name));
    page.setDefaultTimeout(15_000);
    await page.getByRole('button', { name: 'Lyrics' }).click();
    type Section = { instanceId: string; lines: string[]; role: string | null; hint?: string | null };
    const sections = async (at: Page = page) => ((await tool(at, 'lyrics_get', { nonce: Math.random() })) as unknown as { sections: Section[] }).sections;
    const [verse, chorus] = (await sections()).map((one) => one.instanceId) as [string, string];
    const at = (what: string, id: string) => page.getByTestId(`lyrics-${what}-${id}`);

    await expect(page.getByTestId('lyrics-write-song'), 'without a voice in the song nobody writes it').toHaveAttribute('title', /.+/);
    await at('role', verse).fill('bridge');
    await at('role', verse).blur();
    await expect.poll(async () => (await sections())[0]!.role).toBe('bridge');
    await at('select', chorus).click();
    await expect(at('card', chorus)).toHaveClass(/border-sas-accent/);
    await at('write-words', chorus).click();
    await at('lines', chorus).fill('Home, home');
    await at('lines', chorus).blur();
    await expect.poll(async () => (await sections())[1]!.lines).toEqual(['Home, home']);
    await at('hint', chorus).fill('darker');
    await at('hint-send', chorus).click();
    await expect.poll(async () => JSON.stringify((await sections())[1]), 'the note is kept').toContain('darker');
    // A section that nobody sings yet: its scene is opened, where a voice is added.
    const shown = page.getByTestId('accordion-section-scenes').locator('[aria-expanded]').first();
    await openPanel(page, 'scenes');
    await page.locator(`[data-scene-id="${song.scenes.B}"]`).first().click();
    await expect(shown).toContainText('Scenes — B');
    await at('add-vocals', verse).click();
    await expect(page.getByTestId('arrangement-opened')).toContainText('composing A');
    await expect(shown, 'the scene of that section').toContainText('Scenes — A');
    await expect.poll(async () => (await project(page) as unknown as { active_scene_id: string }).active_scene_id).toBe(song.scenes.A);
    // The same from the Arrangement: a section opened by a double click, and from its menu.
    await page.getByRole('button', { name: 'Arrangement', exact: true }).click();
    const section = page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]');
    await section.nth(1).dblclick();
    await expect(shown).toContainText('Scenes — B');
    await section.nth(0).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /Edit this scene/ }).click();
    await expect(shown).toContainText('Scenes — A');
    await page.waitForTimeout(1500);
    await expect(shown, 'and it stays').toContainText('Scenes — A');
  });

  test('a key for Freesound is kept and forgotten, sounds of one\'s own are asked for where they are played, and a new project is given up', async ({ page, electronApp }, info) => {
    const service = await accountService(electronApp);
    try {
      await compose(page, (name) => info.outputPath(name), []);
      // Only the OS picker is replaced.
      mkdirSync(info.outputPath('mine'));
      writeFileSync(info.outputPath('mine/Kick.wav'), tone(120, 0.1, 1));
      await electronApp.evaluate(({ dialog }, picked) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
      }, info.outputPath('mine'));
      await tool(page, 'plugin_enable', { pluginId: '@signalsandsorcery/freesound' });
      await page.reload();
      await apiReady(page);
      await openPanel(page, 'freesound');
      const panel = page.getByTestId('accordion-section-freesound'), key = panel.getByTestId('freesound-api-key-input');
      await panel.getByTestId('freesound-save-key').click();
      await expect(page.getByText('API key required')).toBeVisible();
      await key.fill('made-up-for-a-test');
      await panel.getByTestId('freesound-client-id-input').fill('nobody');
      await panel.getByTestId('freesound-save-key').click();
      await expect(panel.getByTestId('freesound-connect')).toBeVisible();
      await expect(key, 'the key is no longer on the page').toHaveCount(0);
      await panel.getByRole('button', { name: 'Forget credentials' }).click();
      await expect(key).toHaveValue('');

      await allow(electronApp);
      // The sounds of one's own, asked for from the panel that plays them.
      for (const kind of ['drums', 'instruments'] as const) {
        const wizard = page.getByRole('dialog', { name: `Import your own ${kind}` });
        const ask = async (button: string) => {
          await openPanel(page, kind);
          await page.getByTestId(`accordion-section-${kind}`).getByTestId(button).click();
          await expect(wizard).toBeVisible();
          await wizard.getByRole('button', { name: 'Close' }).click();
          await expect(wizard).toHaveCount(0);
        };
        const { packs } = await tool(page, 'user_sample_list', { kind, nonce: Math.random() }) as unknown as { packs: { packId: string }[] };
        for (const { packId } of packs) await tool(page, 'user_sample_remove', { packId });
        await page.reload();
        await apiReady(page);
        await ask(`import-own-samples-cta-${kind}`); // while there are none
        await ownLibrary(page, info.outputPath(kind), kind);
        await page.reload();
        await apiReady(page);
        await ask(`import-own-samples-${kind}-button`);
      }

      // The rows of the window, one of them folded and back.
      await page.getByTestId('deck-collapse-composer').click();
      await page.getByTestId('deck-collapsed-composer').getByTestId('deck-collapse-composer').click();
      await expect(page.getByTestId('deck-collapsed-composer')).toHaveCount(0);

      // A new project, given up before it has a name.
      const open = (await project(page)).id;
      await page.getByTitle('Project options', { exact: true }).click();
      await page.getByTestId('project-menu-new').click();
      await page.getByTestId('new-project-cancel-button').click();
      await expect(page.getByTestId('new-project-cancel-button')).toHaveCount(0);
      expect((await project(page)).id, 'the project stays').toBe(open);
      // With none open there is the list, and a new one can be begun and left there too.
      await tool(page, 'project_close', {});
      await page.getByTestId('project-selector-new-btn').click();
      await page.getByTestId('project-selector-new-name-input').fill('Not this one');
      await page.getByTestId('project-selector-new-back').click();
      await expect(page.getByTestId('project-selector-new-form')).toHaveCount(0);
      await expect(page.getByTestId('project-selector-new-btn')).toBeVisible();
    } finally {
      await service.close();
    }
  });
});
