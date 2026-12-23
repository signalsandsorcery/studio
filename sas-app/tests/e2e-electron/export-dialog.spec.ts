import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './fixtures/electron-fixture';
import { arrangeSong } from './arranged';
import { isolated } from './isolated-profile';
import { readWav } from './tones';

const files = (dir: string): string[] => existsSync(dir)
  ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)) : [];

/** The Export dialog as a musician uses it: what it says at the end is what is on disk. */
test.describe('The Export dialog, in a disposable desktop profile', () => {
  test.skip(!isolated || process.platform !== 'darwin', 'Dedicated isolated native runner on macOS required');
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
    expect(listed.map(name => name.split('/').pop()).sort(), 'the list is what is on disk').toEqual(first.map(name => name.split('/').pop()).sort());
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

    // A folder that is not there any more is made again, and the same dialog goes on.
    const gone = info.outputPath('gone');
    await to.fill(gone);
    await start.click();
    await expect(done).toContainText('Exported 2 files', { timeout: 60_000 });
    expect(wavs(gone)).toHaveLength(2);
  });
});
