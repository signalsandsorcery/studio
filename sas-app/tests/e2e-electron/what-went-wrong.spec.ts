import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { engine } from './engine-call';
import { isolated } from './isolated-profile';
import { setClosed } from './this-computer';
import { compose, PARTS, tool } from './tones';

/** What Desktop says when something goes wrong: in words that tell what happened and what to do, without a code. */

const CODE = /E[A-Z]{4,}|\w_\w|\w:\w|127\.0\.0\.1|remote method|Error:/;
const told = (page: Page, title: string | RegExp) => page.locator('h4', { hasText: title }).locator('xpath=following-sibling::p');

test.describe('What goes wrong is said in words, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(90_000);

  test('a scene that cannot be written to the chosen folder', async ({ page, electronApp }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const folder = info.outputPath('closed');
    mkdirSync(folder); setClosed(folder, true);
    await electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog;
    }, join(folder, 'Mix.wav'));
    try {
      const scenes = page.getByTestId('accordion-header-scenes');
      if ((await scenes.getAttribute('aria-expanded')) !== 'true') await scenes.click();
      await page.locator(`[data-testid$="-export-audio-btn-${sceneId}"]`).click({ timeout: 10_000 });
      const words = told(page, 'Export failed');
      await expect(words).toContainText(/folder/i, { timeout: 30_000 });
      expect(await words.textContent()).not.toMatch(CODE);
      expect(readdirSync(folder)).toEqual([]);
    } finally { setClosed(folder, false); }
  });

  test('changes a plug-in lost in a crash are told once, by its name and its track\'s', async ({ page, electronApp }, info) => {
    const { ids: [id] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const { decks } = (await engine('project.snapshot')).project as { decks: { scenes: { tracks: { id: string; chain: { id: string }[] }[] }[] }[] };
    const slotId = decks.flatMap(deck => deck.scenes).flatMap(scene => scene.tracks).find(track => track.id === id)!.chain[0]!.id;
    const state = await engine('plugin.getHostState');
    // The engine of today does not send this yet: its event as it will come, at the place where the app takes it.
    const lost = (count: number) => electronApp.evaluate(async ({ app }, params) => {
      const load = (process as unknown as { mainModule: { require(path: string): { relayCorePluginHostEvent(p: unknown): Promise<void> } } }).mainModule.require;
      await load(`${app.getAppPath()}/services/core-plugin-host.js`).relayCorePluginHostEvent(params);
    }, { ...state, droppedEdits: [{ slotId, plugin: 'Surge XT', count }] });
    const words = told(page, 'Plugin changes lost');
    await lost(2);
    await expect(words).toHaveText('After a plugin crash, the last unsaved changes in Surge XT on "synth" could not be brought back. Its saved setting is back.');
    await lost(2);
    await page.waitForTimeout(500);
    await expect(words, 'the same loss is told once').toHaveCount(1);
    await lost(3);
    await expect(words, 'a new loss is told again').toHaveCount(2);
    await tool(page, 'project_save', {});
  });
});
