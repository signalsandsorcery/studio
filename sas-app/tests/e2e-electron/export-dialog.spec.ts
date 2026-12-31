import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './fixtures/electron-fixture';
import { arrangeSong } from './arranged';
import { isolated, isolatedWithPlugins } from './isolated-profile';
import { MAC } from './this-computer';
import { readWav, tool } from './tones';

const files = (dir: string): string[] => existsSync(dir)
  ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)) : [];

/** The Export dialog as a musician uses it: what it says at the end is what is on disk. */
test.describe('The Export dialog, in a disposable desktop profile', () => {
  test.skip(!isolated || process.platform === 'linux', 'Dedicated isolated native runner on macOS or Windows required');
  test.setTimeout(150_000);

  test('every kind of file, then at once another export; a full disk is told, a folder that is gone is made again', async ({ page }, info) => {
    await arrangeSong(page, name => info.outputPath(name));
    const dir = info.outputPath('songs');
    mkdirSync(dir);
    await page.getByTestId('arrangement-export').click();
    for (const box of ['stems', 'editable']) await page.getByTestId(`export-${box}`).check();
    await page.getByTestId('export-samplerate').selectOption('44100');
    await page.getByTestId('export-bitdepth').selectOption('16');
    const to = page.getByTestId('export-destination'), start = page.getByTestId('export-start');
    const done = page.getByTestId('export-done'), failed = page.getByTestId('export-failed');
    const wavs = (folder: string) => files(folder).filter(file => file.endsWith('.wav'));
    await to.fill(dir);
    await start.click();
    await expect(done).toContainText('Exported 4 files', { timeout: 60_000 });
    await expect(page.getByTestId('export-warnings'), 'nothing is left out').toHaveCount(0);
    await expect(page.getByTestId('export-resampled')).toContainText('48000 → 44100 Hz');
    const listed = await page.getByTestId('export-files').locator('[title]').evaluateAll(rows => rows.map(row => row.getAttribute('title')!));
    const first = wavs(dir);
    expect(listed.map(name => name.split(/[\\/]/).pop()).sort(), 'the list is what is on disk').toEqual(first.map(name => name.split(/[\\/]/).pop()).sort());
    for (const file of first) {
      const { left, rate } = readWav(file);
      expect([file, rate]).toEqual([file, file.includes('Master') ? 44100 : 48000]);
      expect(left.length / rate, file).toBeGreaterThanOrEqual(3.9);
      expect(left.reduce((most, v) => Math.max(most, Math.abs(v)), 0), `${file} is heard`).toBeGreaterThan(0.005);
    }

    // At once the next one, with the editable stems alone: a folder of its own, and the first stays as it is.
    await page.getByRole('button', { name: 'Export again' }).click();
    for (const box of ['mix', 'master', 'stems']) await page.getByTestId(`export-${box}`).uncheck();
    await start.click();
    await expect(done).toContainText('Exported 2 files', { timeout: 60_000 });
    expect(readdirSync(dir)).toHaveLength(2);
    const second = wavs(dir).filter(file => !first.includes(file));
    expect(second, 'a file for each layer, also without a bus').toHaveLength(2);
    expect(second.every(file => readWav(file).left.some(v => Math.abs(v) > 0.005))).toBe(true);
    expect(wavs(dir)).toEqual(expect.arrayContaining(first));

    await page.getByRole('button', { name: 'Export again' }).click();
    if (MAC) { // Windows makes a small disk only for an administrator
    const disk = info.outputPath('disk'), image = info.outputPath('small');
    mkdirSync(disk);
    execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-size', '1m', '-fs', 'HFS+', '-volname', 'Small', image]);
    execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-mountpoint', disk, `${image}.dmg`]);
    try {
      writeFileSync(join(disk, 'other'), Buffer.alloc(500_000));
      await to.fill(disk);
      await start.click();
      await expect(failed).toContainText(/^Not enough free disk space to export this arrangement/, { timeout: 60_000 });
      expect(wavs(disk)).toEqual([]);
      await failed.getByRole('button', { name: 'Back' }).click();
    } finally { execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', '-force', disk]); }
    }

    // A folder that is not there any more is made again, and the same dialog goes on.
    const gone = info.outputPath('gone');
    await to.fill(gone);
    await start.click();
    await expect(done).toContainText('Exported 2 files', { timeout: 60_000 });
    expect(wavs(gone)).toHaveLength(2);
  });
});

test.describe('The Export dialog with an effect that rings on, in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(150_000);

  test('with an echo on a panel, what rings on after the last bar is in the file, to where it is silent; a fixed end is a fixed end', async ({ page }, info) => {
    let pluginId = '';
    await expect.poll(async () => {
      pluginId = ((await tool(page, 'list_effects', {})).effects as { name: string; pluginId: string }[]).find(({ name }) => name === 'Surge XT Effects')?.pluginId ?? '';
      return pluginId;
    }, { timeout: 60_000, message: 'the effect that this test uses is installed' }).not.toBe('');
    await arrangeSong(page, name => info.outputPath(name), ['A'], 'page', async () => {
      await tool(page, 'fx_add_plugin', { panel: 'synths', pluginId }); // as it comes it is an echo
    });
    const dir = info.outputPath('songs');
    mkdirSync(dir);
    const done = page.getByTestId('export-done');
    const song = 2;
    const ends = async (): Promise<{ seconds: number; ringing: number; last: number }> => {
      const before = files(dir);
      await page.getByTestId('export-start').click();
      await expect(done).toContainText('Exported 2 files', { timeout: 60_000 });
      const made = files(dir).filter(file => !before.includes(file));
      const { left, rate } = readWav(made.find(file => file.endsWith('Mix.wav'))!);
      const most = (from: number, to: number) => left.subarray(Math.round(from * rate), Math.round(to * rate)).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      const seconds = left.length / rate;
      await expect(done, 'the length that the page tells').toContainText(`${seconds.toFixed(1)} s`);
      const master = readWav(made.find(file => file.includes('Master'))!);
      expect(master.left.length / master.rate, 'the master ends where the mix ends').toBeCloseTo(seconds, 2);
      await page.getByRole('button', { name: 'Export again' }).click();
      return { seconds, ringing: most(song, song + 0.3), last: most(seconds - 0.05, seconds) };
    };
    await page.getByTestId('arrangement-export').click();
    await page.getByTestId('export-destination').fill(dir);
    const auto = await ends();
    console.log('MEASURED auto', JSON.stringify(auto));
    expect(auto.seconds, 'longer than the song').toBeGreaterThan(song + 0.3);
    expect(auto.ringing, 'and heard there').toBeGreaterThan(0.001);
    expect(auto.last, 'silent at its end').toBeLessThan(0.0001);
    await page.getByTestId('export-tail-mode').selectOption('fixed');
    await page.getByTestId('export-tail-seconds').fill('0');
    const fixed = await ends();
    console.log('MEASURED fixed', JSON.stringify(fixed));
    expect(fixed.seconds).toBeCloseTo(song, 2);
  });
});
