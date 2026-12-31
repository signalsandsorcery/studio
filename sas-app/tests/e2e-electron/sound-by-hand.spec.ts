import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { apiReady, openPanel, standsStill } from '../flows/studio-page';
import { arrangement, arrangeSong, box, reopen as reopenSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, choose, compose, heard, master, play, readWav, silent, type Studio, tool } from './tones';

/*
 * What a musician changes by hand in how a scene sounds: alternatives that take turns, a mix set by one track, an
 * animation taken away; and in the Arranger a copied section that outlives a reload, and an export that is stopped.
 */

const undo = (page: Page) => page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
/** The loudest and the softest half second in `seconds`, in dB. One half second may stand out: where a long note's loop begins again, its end and its start are heard together. */
const range = (page: Page, seconds: number) => page.evaluate(async time => {
  const { masterMonitor } = (window as unknown as Studio).electronAPI;
  await new Promise(resolve => setTimeout(resolve, 1500));
  const halves: number[] = [];
  for (const end = performance.now() + time; performance.now() < end;) {
    let loudest = -120;
    for (const half = performance.now() + 500; performance.now() < half; await new Promise(resolve => setTimeout(resolve, 25))) {
      const { leftDb, rightDb } = await masterMonitor.getLevels();
      loudest = Math.max(loudest, leftDb, rightDb);
    }
    halves.push(loudest);
  }
  const sorted = [...halves].sort((a, b) => a - b);
  return { most: sorted.at(-3)!, least: sorted[2]!, halves: halves.map(Math.round) };
}, seconds * 1000);

test.describe('Sound changed by hand in a disposable desktop profile', () => {
  test.skip(!isolated || process.platform === 'linux', 'Dedicated isolated native runner on macOS or Windows required');
  test.setTimeout(240_000);

  test('alternatives, an anchored mix, an animation taken away, a section pasted after a reload, an export stopped', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => info.outputPath(name), [['synth', 480, 0.2], ['bass', 120, 0.05]]);
    await tool(page, 'scene_set_bars', { sceneId, barLength: 2 });
    await openPanel(page, 'synths');
    const synths = page.getByTestId('accordion-section-synths'), rows = synths.getByTestId('sdk-track-row-wrapper');

    // Two equal tracks that take turns are one of them at a time; with the copy softer, the level goes up and down.
    await rows.first().getByTestId('sdk-copy-button').click();
    await expect(rows).toHaveCount(2);
    const soft = await rows.nth(1).getAttribute('data-track-id');
    await tool(page, 'dsl_track_volume', { trackId: soft, volume: 0.2 });
    await rows.first().getByTestId('sdk-fx-button').click();
    const pair = rows.first().getByTestId('sdk-alt-section');
    await pair.getByTestId('sdk-alt-picker').selectOption({ index: 1 });
    await pair.getByTestId('sdk-alt-group').click();
    await expect(synths.locator('[data-testid^="sdk-alt-active-"]'), 'one group of two').toHaveCount(2);
    await play(page);
    const turns = await range(page, 10);
    expect(turns.most, 'they are heard').toBeGreaterThan(-40);
    expect(turns.most - turns.least, 'first the loud one, then the soft one').toBeGreaterThan(6);

    const pin = synths.locator('[data-testid^="sdk-alt-group-pin-"]');
    await pin.click();
    const held = await range(page, 10);
    expect(held.most - held.least, `pinned: one of them stays: ${JSON.stringify({ turns, held })}`).toBeLessThan(2);
    await pin.click();
    const again = await range(page, 10);
    expect(again.most - again.least, 'not pinned: they take turns again').toBeGreaterThan(6);

    await synths.locator('[data-testid^="sdk-alt-remove-"]').first().click();
    await expect(synths.locator('[data-testid^="sdk-alt-active-"]'), 'no group any more').toHaveCount(0);
    const both = await range(page, 10);
    expect(both.most - both.least, `both play all the time: ${both.halves}`).toBeLessThan(2);
    await play(page);
    await silent(page, 'stopped');

    // The mix moves with its anchor: a target far below, and Undo.
    const playing = async () => { await play(page); const { level } = await heard(page); await play(page); return level; };
    const before = await playing();
    await page.getByTestId('anchor-mix-btn').click();
    const apply = page.getByTestId('anchor-mix-modal-apply-btn'), anchor = page.getByTestId('anchor-mix-modal-anchor-select');
    await expect(anchor, 'the first measurement is over').toBeEnabled({ timeout: 30_000 });
    await anchor.selectOption({ index: 1 });
    await expect(anchor).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('anchor-mix-modal-target-custom').fill('-24');
    await expect(apply).toBeEnabled();
    await apply.click();
    await expect(page.getByTestId('anchor-mix-modal')).toHaveCount(0, { timeout: 30_000 });
    expect(before - await playing(), 'every track is softer').toBeGreaterThan(4);
    expect(await undo(page)).toMatchObject({ ok: true });
    expect(Math.abs(await playing() - before), 'one Undo, the mix as it was').toBeLessThan(1);

    // An animation, heard, then taken away with its own button.
    await tool(page, 'plugin_enable', { pluginId: '@signalsandsorcery/animate' });
    await openPanel(page, 'animate');
    const animate = page.getByTestId('accordion-section-animate');
    await animate.getByRole('button', { name: /Add/ }).click();
    await animate.getByRole('button', { name: /Autopan/ }).click();
    const card = page.getByTestId('animation-card-autopan');
    await card.getByTestId('picker-targets').getByRole('button').first().click();
    await play(page);
    expect((await heard(page, 6)).swing, 'it swings').toBeGreaterThan(1);
    await card.getByRole('button', { name: 'remove Autopan' }).click();
    await expect(card).toHaveCount(0);
    await page.waitForTimeout(4_000); // the loop it was in goes to its end
    expect((await heard(page, 6)).swing, 'and stays in the middle').toBeLessThan(0.5);
    await play(page);

    // A section copied before a reload is pasted after it.
    await arrangeSong(page, name => info.outputPath(name));
    const sections = page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]');
    const press = async () => { await standsStill(sections.first()); const b = await box(sections.first()); await page.mouse.click(b.x + b.width / 4, b.y + b.height / 2); };
    await expect(sections).toHaveCount(2);
    await press();
    await choose(electronApp, 'Copy');
    await page.reload();
    await apiReady(page);
    const show = page.getByRole('button', { name: 'Show arranger' });
    await expect(sections.first().or(show).first()).toBeVisible();
    if (!await sections.first().isVisible()) await show.click();
    await expect(sections).toHaveCount(2);
    await press();
    await choose(electronApp, 'Paste');
    await expect(sections, 'the copied section').toHaveCount(3);
    await reopenSong(page);
    await expect.poll(async () => Object.keys((await arrangement(page)).instances).length, 'saved').toBe(3);
    const mode = page.getByTestId('arrangement-mode');
    await expect(mode, 'a project that opens composes').toHaveText('Arrange');
    await mode.click(); // Export is there while arranging
    await expect(mode).toHaveText('Arranging');

    // A long song's export, stopped with its Cancel: the page says so, and what is left is whole.
    for (let i = 0; i < 12; i++) await tool(page, 'arrangement_insert_instance', { scene: 'A', lengthBars: 64, nonce: i });
    const dir = info.outputPath('stopped');
    mkdirSync(dir);
    await page.getByTestId('arrangement-export').click();
    await page.getByTestId('export-stems').check();
    await page.getByTestId('export-destination').fill(dir);
    await page.getByTestId('export-start').click();
    await page.getByTestId('export-cancel').click();
    await expect(page.getByTestId('export-failed')).toContainText('Export cancelled', { timeout: 30_000 });
    for (const left of readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.wav'))) {
      const { left: samples, rate } = readWav(join(left.parentPath, left.name));
      expect(samples.length / rate, `${left.name} is whole`).toBeGreaterThan(12 * 64);
    }
    expect(await master(page), 'nothing plays').toBeLessThan(-60);
  });
});
