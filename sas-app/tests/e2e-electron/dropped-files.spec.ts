import { mkdirSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { openPanel, project } from '../flows/studio-page';
import { arrangement, arrangeSong, box } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, PARTS, tone, tool } from './tones';

type Heard = { heard: string[] };

/** Real files let go over Studio, as Finder does it. The page writes down, in milliseconds, what it heard of it and when the notice came and went. */
async function letGo(page: Page, files: string[], at: { x: number; y: number }): Promise<void> {
  await page.evaluate(() => {
    const start = performance.now(), heard: string[] = (window as unknown as Heard).heard = [];
    const note = (what: string): void => { heard.push(`${what} ${Math.round(performance.now() - start)}`); };
    for (const what of ['dragenter', 'dragover', 'dragleave', 'drop']) window.addEventListener(what, () => note(what), { capture: true, once: true });
    let shown = false;
    const watch = new MutationObserver(() => {
      const now = document.body.textContent!.includes('Files cannot be dropped here');
      if (now === shown) return;
      shown = now;
      note(now ? 'notice shown' : 'notice gone');
    });
    watch.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => watch.disconnect(), 70_000);
    Object.assign(window, { letGoReturned: () => note('test goes on') });
  });
  const cdp = await page.context().newCDPSession(page);
  const data = { items: [], files, dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await cdp.send('Input.dispatchDragEvent', { type, ...at, data });
  await cdp.detach();
  await page.evaluate(() => (window as unknown as { letGoReturned(): void }).letGoReturned());
}

test.describe('Files dropped on Studio in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('a file, a folder, an unreadable file or ten at once, over any part: Studio stays, says where to import, and the song is as it was', async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), PARTS);
    const folder = info.outputPath('sounds'), wav = info.outputPath('drop.wav'), midi = info.outputPath('drop.mid'), locked = info.outputPath('locked.wav');
    mkdirSync(folder);
    writeFileSync(wav, tone(480, 0.1, 1));
    writeFileSync(midi, Buffer.from('4d54686400000006000000010060' + '4d54726b0000000c' + '00903c40' + '60803c40' + '00ff2f00', 'hex'));
    writeFileSync(locked, tone(480, 0.1, 1), { mode: 0o000 });
    const ten = Array.from({ length: 10 }, (_, i) => { const file = info.outputPath(`ten-${i}.wav`); writeFileSync(file, tone(480, 0.1, 1)); return file; });
    const whole = async () => JSON.stringify([(await project(page)).scenes.length, (await tool(page, 'dsl_list_tracks', { nonce: Math.random() })).tracks]);
    const before = await whole();
    const words = page.getByRole('status').filter({ hasText: 'Files cannot be dropped here' });
    const over = async (what: string, files: string[], target: ReturnType<Page['locator']>) => {
      const { x, y, width, height } = await box(target);
      await letGo(page, files, { x: x + width / 2, y: y + Math.min(height / 2, 60) });
      await expect(words.first(), what).toBeVisible().catch(async (error: Error) => {
        throw new Error(`${error.message}\nThe page heard: ${await page.evaluate(() => (window as unknown as Heard).heard.join(', '))}`);
      });
      await expect(words.first()).toContainText('"From disk" in the Loops panel');
      await words.first().locator('..').getByRole('button', { name: 'Close' }).click();
      await expect(words, `${what}: told once`).toHaveCount(0);
      expect(page.url(), `${what}: Studio is still there`).toMatch(/dist\/renderer\/index\.html/);
    };
    for (const [id, files] of [['scenes', [midi]], ['synths', ten], ['drums', [locked]], ['bass', [wav, midi]], ['samples', [wav]]] as const) {
      await openPanel(page, id);
      await over(`on the ${id} panel`, [...files], page.getByTestId(`accordion-section-${id}`));
    }
    await openPanel(page, 'synths');
    await over('a sound on a track', [wav], page.locator('[data-testid="sdk-track-row-wrapper"]').first());
    expect(await whole(), 'nothing in the song changed').toBe(before);

    const song = await arrangeSong(page, name => info.outputPath(name));
    const arranged = await arrangement(page);
    const pane = page.getByTestId('arrangement-pane');
    await over('a sound on a section', [wav], pane.locator('[data-sas-part="instance"]').first());
    await over('a folder on a track of the arrangement', [folder], pane.locator(`[data-sas-part="track"][data-track-id="${song.tracks.A}"]`));
    expect(await arrangement(page), 'nor in the arrangement').toEqual(arranged);
  });
});
