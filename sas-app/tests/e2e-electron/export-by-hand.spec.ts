import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readWav } from './tones';

/** Every choice of the Export dialog, judged by the files. What a musician chose stays chosen for the next export. */

const SONG = 2; // seconds
const wavs = (folder: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.wav')).map(name => join(folder, name));
const bitsOf = (file: string): number => { const bytes = readFileSync(file); return bytes.readUInt16LE(bytes.indexOf('fmt ') + 8 + 14); };
const loudest = (file: string): number => 20 * Math.log10(readWav(file).left.reduce((most, v) => Math.max(most, Math.abs(v)), 0));

/** The folder that is chosen next, and what was shown in the file manager. */
const dialogs = (app: ElectronApplication, folder: string): Promise<void> => app.evaluate(({ dialog, shell }, path) => {
  dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog;
  shell.showItemInFolder = (file: string) => { (globalThis as unknown as { shown?: string }).shown = file; };
  shell.openPath = async (file: string) => { (globalThis as unknown as { shown?: string }).shown = file; return ''; };
}, folder);

test.describe('Export by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  /** Exports, and answers the files that are new. */
  const exported = async (page: Page, folder: string): Promise<string[]> => {
    const before = wavs(folder);
    await page.getByTestId('export-start').click();
    await expect(page.getByTestId('export-done')).toBeVisible({ timeout: 60_000 });
    return wavs(folder).filter(file => !before.includes(file));
  };
  const named = (files: string[], word: string): string => files.find(file => file.endsWith('.wav') && file.includes(word))!;

  test('name, folder, loudness, depth, rate, stems and tail are in the files as they were chosen, and are still chosen the next time', async ({ page, electronApp }, info) => {
    await arrangeSong(page, name => info.outputPath(name), ['A'], 'tool');
    const folder = info.outputPath('songs');
    mkdirSync(folder);
    await dialogs(electronApp, folder);
    await page.getByTestId('arrangement-export').click();
    await page.getByTestId('export-name').fill('Night Bounce');
    await page.getByTestId('export-choose-folder').click();
    await expect(page.getByTestId('export-destination')).toHaveValue(folder);

    // What cannot be exported is said before anything is written.
    const says = async (words: string): Promise<void> => { await page.getByTestId('export-start').click(); await expect(page.getByTestId('export-problem')).toHaveText(words); };
    for (const box of ['mix', 'master']) await page.getByTestId(`export-${box}`).uncheck();
    await says('Choose at least one thing to export.');
    for (const box of ['mix', 'master', 'stems']) await page.getByTestId(`export-${box}`).check();
    await page.getByTestId('export-destination').fill('');
    await says('Choose a destination folder.');
    await page.getByTestId('export-choose-folder').click();
    await page.getByTestId('export-preset').selectOption('custom');
    await page.getByTestId('export-target').fill('-70');
    await says('Target loudness must be between −60 and −1 LUFS.');
    await page.getByTestId('export-target').fill('-24');
    await page.getByTestId('export-ceiling').fill('3');
    await says('True-peak ceiling must be between −20 and 0 dBTP.');
    expect(wavs(folder)).toEqual([]);

    await page.getByTestId('export-ceiling').fill('-6');
    await page.getByTestId('export-bitdepth').selectOption('32');
    await page.getByTestId('export-samplerate').selectOption('96000');
    await page.getByTestId('export-stem-bitdepth').selectOption('24');
    await page.getByTestId('export-tail-mode').selectOption('fixed');
    await page.getByTestId('export-tail-seconds').fill('1');
    const soft = await exported(page, folder);
    expect(soft).toHaveLength(3);
    for (const file of soft) {
      expect(file).toContain('Night Bounce');
      const { left, rate } = readWav(file);
      expect(left.length / rate, `${file}: the song and one second`).toBeCloseTo(SONG + 1, 2);
    }
    const master = named(soft, 'Master'), mix = soft.find(file => file.endsWith('Mix.wav'))!, stem = soft.find(file => file !== master && file !== mix)!;
    expect([bitsOf(mix), bitsOf(master), bitsOf(stem)]).toEqual([32, 32, 24]);
    expect([readWav(mix).rate, readWav(master).rate]).toEqual([48_000, 96_000]);
    expect(loudest(master)).toBeLessThanOrEqual(-5.9);
    await expect(page.getByTestId('export-report')).toContainText(/target [-−]24\.0 LUFS, ceiling [-−]6\.0 dBTP/);
    const reached = Number(/-?\d+\.\d+/.exec((await page.getByTestId('export-report-lufsI').locator('td').last().innerText()).replace('−', '-'))![0]);
    expect(reached).toBeCloseTo(-24, 0);
    await page.getByTestId('export-reveal').click();
    await expect.poll(() => electronApp.evaluate(() => (globalThis as unknown as { shown?: string }).shown)).toContain('Night Bounce');

    // Louder, with everything else as it was.
    await page.getByRole('button', { name: 'Export again' }).click();
    await page.getByTestId('export-preset').selectOption('loud');
    await page.getByTestId('export-bitdepth').selectOption('24');
    await page.getByTestId('export-samplerate').selectOption('48000');
    await page.getByTestId('export-stems').uncheck();
    const loud = await exported(page, folder);
    expect(loud).toHaveLength(2);
    expect([bitsOf(named(loud, 'Master')), readWav(named(loud, 'Master')).rate]).toEqual([24, 48_000]);
    expect(loudest(named(loud, 'Master')), 'louder than the soft one, and below its ceiling').toBeGreaterThan(loudest(master) + 3);
    expect(loudest(named(loud, 'Master'))).toBeLessThanOrEqual(-0.9);

    await page.getByRole('button', { name: 'Dismiss export dialog' }).click();
    await expect(page.getByTestId('export-done')).toBeHidden();
    await page.getByTestId('arrangement-export').click();
    await expect(page.getByTestId('export-preset')).toHaveValue('loud');
    await expect(page.getByTestId('export-bitdepth')).toHaveValue('24');
    await expect(page.getByTestId('export-samplerate')).toHaveValue('48000');
    await expect(page.getByTestId('export-tail-mode')).toHaveValue('fixed');
    await expect(page.getByTestId('export-stems')).not.toBeChecked();
    await expect(page.getByTestId('export-name')).toHaveValue('Night Bounce');
  });

  test('Cancel ends an export that runs, says so, and the next one is whole', async ({ page, electronApp }, info) => {
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B', 'C', 'D', 'E', 'F'], 'tool');
    const folder = info.outputPath('songs');
    mkdirSync(folder);
    await dialogs(electronApp, folder);
    await page.getByTestId('arrangement-export').click();
    await page.getByTestId('export-choose-folder').click();
    for (const box of ['stems', 'editable', 'song']) await page.getByTestId(`export-${box}`).check();
    await page.getByTestId('export-samplerate').selectOption('96000');
    await page.getByTestId('export-start').click();
    await page.getByTestId('export-cancel').click();
    await expect(page.getByTestId('export-failed')).toContainText('Export cancelled.', { timeout: 30_000 });
    await page.getByTestId('export-failed').getByRole('button', { name: 'Back' }).click();
    for (const box of ['stems', 'editable', 'song']) await page.getByTestId(`export-${box}`).uncheck();
    const files = await exported(page, folder);
    expect(files).toHaveLength(2);
    for (const file of files) expect(readWav(file).left.length / readWav(file).rate).toBeGreaterThanOrEqual(6 * SONG - 0.1);
  });
});
