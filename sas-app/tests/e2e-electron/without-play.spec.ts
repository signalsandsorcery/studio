import type { Page } from '@playwright/test';
import { pull } from '../flows/mixer';
import { apiReady, openPanel, project } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, PARTS, tool } from './tones';

/** Changes made on the page of a song that was never played, saved in the same moment: each is there when it is opened again. */

test.describe('A song changed and saved without a Play, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('words, a note, levels, mute and tempo changed by hand are saved, however soon Save comes', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    // With two scenes the tempo is locked.
    for (const { id } of (await project(page)).scenes) if (id !== sceneId) await tool(page, 'scene_delete', { sceneId: id });
    await tool(page, 'project_save', {});
    const { path } = await project(page) as unknown as { path: string };
    const section = page.getByTestId('accordion-section-synths');
    const row = section.getByTestId('sdk-track-row-wrapper').first();
    const strip = section.getByTestId('panel-master-strip').locator('input[type=range]').first();
    const slider = row.locator('[title^="Volume:"] input[type=range]');
    const grid = async () => {
      if (await row.getByTestId('sdk-pr-grid').isVisible()) return;
      await row.getByTestId('sdk-plugin-button').click();
      await row.getByTestId('sdk-drawer-tab-edit').click();
      await expect(row.getByTestId('sdk-pr-grid')).toBeVisible();
    };
    const synths = () => openPanel(page, 'synths');
    const card = page.locator(`[data-testid="vertical-scene-nav-scene"][data-scene-id="${sceneId}"]`).getByTestId('vertical-scene-nav-level');

    /** What is changed, where, how, and what the page shows for it. */
    const changes: readonly (readonly [what: string, open: () => Promise<void>, change: () => Promise<void>, shown: () => Promise<unknown>])[] = [
      ['the words that describe a part', synths, () => row.getByTestId('sdk-prompt-input').pressSequentially('warm and slow'), () => row.getByTestId('sdk-prompt-input').inputValue()],
      ['a drawn note', async () => { await synths(); await grid(); }, () => row.getByTestId('sdk-pr-grid').click({ position: { x: 160, y: 60 } }), () => row.getByTestId('sdk-pr-note').count()],
      ['a track\'s volume', synths, () => pull(page, slider, 0.4), async () => Number(await slider.inputValue()).toFixed(2)],
      ['a track\'s mute', synths, () => row.getByRole('button', { name: /^Mute / }).click(), () => row.getByRole('button', { name: /^Mute / }).getAttribute('title')],
      ['a panel\'s volume', synths, () => pull(page, strip, 0.6), async () => Number(await strip.inputValue()).toFixed(1)],
      ['how far a panel moves with the beat', synths, () => pull(page, section.getByTestId('bus-motion-amount'), 0.7), () => section.getByTestId('bus-motion-amount').inputValue()],
      ['a scene\'s level', () => openPanel(page, 'scenes'), () => pull(page, card.locator('input[type=range]'), 0.6), () => card.getByTestId('vertical-scene-nav-level-value').innerText()],
      ['the tempo', () => openPanel(page, 'chords'), async () => { const bpm = page.getByTestId('bpm-display'); await bpm.getByRole('button').click(); await bpm.locator('input').fill('96'); await bpm.locator('input').press('Enter'); }, () => page.getByTestId('bpm-display').getAttribute('data-bpm')],
    ];
    const lost: string[] = [];
    for (const [what, open, change, shown] of changes) {
      await open();
      if (what === 'a drawn note') await expect.poll(shown).toBe(1);
      const before = await shown();
      await change();
      await page.keyboard.press('Meta', { delay: 60 }); // every way to Save begins with a key held or a click
      await tool(page, 'project_save', { nonce: Math.random() });
      const now = await shown();
      await tool(page, 'project_close', { nonce: Math.random() });
      await tool(page, 'project_open', { path, nonce: Math.random() });
      await page.reload();
      await apiReady(page);
      await open();
      let after: unknown;
      for (let round = 0; round < 15 && JSON.stringify(after = await shown().catch(() => undefined)) !== JSON.stringify(now); round++) await page.waitForTimeout(200);
      expect(now, `${what} is changed`).not.toEqual(before);
      if (JSON.stringify(after) !== JSON.stringify(now)) lost.push(`${what}: ${JSON.stringify({ before, now, after })}`);
    }
    expect(lost, 'changes that were lost').toEqual([]);
  });
});
