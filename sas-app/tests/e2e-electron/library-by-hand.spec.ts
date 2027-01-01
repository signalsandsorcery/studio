import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { appFolder } from './this-computer';
import { compose, tone } from './tones';

/** A musician's own sounds, by hand in Settings: imported folder by folder, backed up, removed and brought back. library-tools.spec.ts hears them. */

type Pack = { packId: string; displayName: string; kind: string; fileCount: number };
type Api = { electronAPI: { invoke(channel: string, ...args: unknown[]): Promise<{ packs?: Pack[] }> } };
const packs = async (page: Page): Promise<Pack[]> => (await page.evaluate(() => (window as unknown as Api).electronAPI.invoke('user-samples:list-packs'))).packs ?? [];
/** What the system's file window answers; no path: it was closed with Cancel. */
const choose = (app: ElectronApplication, path?: string): Promise<void> => app.evaluate(({ dialog }, picked) => {
  dialog.showOpenDialog = (async () => ({ canceled: !picked, filePaths: picked ? [picked] : [] })) as typeof dialog.showOpenDialog;
  dialog.showSaveDialog = (async () => ({ canceled: !picked, filePath: picked ?? '' })) as typeof dialog.showSaveDialog;
}, path);

test.describe('A musician\'s own library by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  // Studio remembers which place a folder was given; the next test starts without that.
  test.afterEach(() => rmSync(join(appFolder(), 'user-samples', '_alias-overrides.json'), { force: true }));

  for (const kind of ['drums', 'instruments'] as const) {
    test(`folders of ${kind} are looked through, given their places and imported; the pack is backed up, removed and brought back`, async ({ page, electronApp }, info) => {
      const source = info.outputPath(`Shelf ${kind}`), zip = info.outputPath('mine.zip'), name = `By hand ${kind} ${Date.now()}`;
      const [known, other] = kind === 'drums' ? ['Kick', 'Odds'] : ['Bass', 'Odds'];
      for (const folder of [known, other]) mkdirSync(join(source, folder), { recursive: true });
      const higher = Date.now() / 1000 % 60; // sounds that an earlier run has left are told as duplicates
      for (const [i, file] of ['One C3.wav', 'Two C4.wav'].entries()) writeFileSync(join(source, known, file), tone((240 + higher) * (i + 1), 0.1, 1));
      writeFileSync(join(source, other, 'Three C4.wav'), tone(360 + higher, 0.1, 1));
      writeFileSync(join(source, other, 'Old.mp3'), 'not a sound that is taken');
      writeFileSync(join(source, other, 'notes.txt'), 'x');
      await compose(page, file => info.outputPath(file), []);

      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      const header = page.getByRole('button', { name: /Sample Librar/ }).first();
      if (await header.getAttribute('aria-expanded') !== 'true') await header.click();
      const begin = page.getByRole('button', { name: kind === 'drums' ? 'Import Drums…' : 'Import Instruments…' });
      const wizard = page.getByRole('dialog', { name: `Import your own ${kind}` });
      const status = (words: string | RegExp) => page.getByText(words).first();

      // The system's window closed without a folder: nothing opens. A folder without sounds says so.
      await choose(electronApp);
      await begin.click();
      await expect(wizard).toBeHidden();
      const empty = info.outputPath('empty');
      mkdirSync(empty);
      await choose(electronApp, empty);
      await begin.click();
      await expect(wizard.getByText('There are no WAV or FLAC files in that folder.')).toBeVisible();
      await wizard.getByRole('button', { name: 'Done' }).click();
      await expect(wizard).toBeHidden();

      // Looked through, and left again without a trace.
      await choose(electronApp, source);
      await begin.click();
      await expect(wizard.getByText('1 other audio file (mp3)')).toBeVisible();
      await expect(wizard.getByText('1 non-audio file(s) ignored.')).toBeVisible();
      await wizard.getByRole('button', { name: 'Cancel' }).click();
      await begin.click();
      await expect(wizard.getByRole('textbox', { name: 'Pack name' })).toHaveValue(basename(source));
      await wizard.getByRole('button', { name: 'Close' }).click();
      expect((await packs(page)).filter(({ displayName }) => displayName === basename(source))).toEqual([]);

      // Each folder is given its place, or none.
      await begin.click();
      await wizard.getByRole('textbox', { name: 'Pack name' }).fill(name);
      const place = async (folder: string, as: string | RegExp): Promise<void> => {
        await wizard.getByRole('button', { name: `Import folder ${folder} as` }).click();
        await page.getByRole('listbox', { name: `Import folder ${folder} as` }).getByRole('option', { name: as }).first().click();
      };
      await place(known, '— skip —');
      await place(other, '— skip —');
      await expect(wizard.getByRole('button', { name: /^Import/ }).last(), 'nothing to import').toBeDisabled();
      await place(known, kind === 'drums' ? /kick/i : /bass/i);
      await expect(wizard.getByText('2 files → 1 folder')).toBeVisible();
      await place(other, kind === 'drums' ? /snare/i : /pad/i);
      await expect(wizard.getByText('3 files → 2 folders')).toBeVisible();
      if (kind === 'instruments') await wizard.getByRole('checkbox', { name: 'Analyze pitch' }).setChecked(true);
      await wizard.getByRole('button', { name: 'Import 3' }).click();
      await expect(wizard.getByText(`Imported 3 samples into ${name}.`)).toBeVisible();
      if (kind === 'drums') {
        await wizard.getByRole('radio', { name: /Use only my imported samples/ }).check();
        await expect(wizard.getByRole('button', { name: 'Apply' })).toBeVisible();
        await wizard.getByRole('radio', { name: /Alongside the factory pack/ }).check();
        await expect(wizard.getByRole('button', { name: 'Apply' }), 'the shipped drums stay').toBeHidden();
      }
      await wizard.getByRole('button', { name: 'Done' }).click();
      const own = async (): Promise<Pack[]> => (await packs(page)).filter(({ displayName }) => displayName === name);
      const row = page.getByText(name, { exact: true }).locator('xpath=ancestor::div[button][1]');
      await expect(row).toContainText(`${kind} · 3 files`);
      expect(await own()).toMatchObject([{ kind, fileCount: 3 }]);

      // The same sounds once more: known ones are left out, or taken on purpose.
      await begin.click();
      await expect(wizard.getByText('· 2 dup')).toBeVisible();
      const skip = wizard.getByRole('checkbox', { name: 'Skip duplicates' });
      await skip.setChecked(true);
      await expect(wizard.getByRole('button', { name: 'Import', exact: true })).toBeDisabled();
      await skip.setChecked(false);
      await expect(wizard.getByRole('button', { name: /^Import \d/ })).toBeEnabled();
      await wizard.getByRole('button', { name: 'Cancel' }).click();

      const files = async (): Promise<number> => (await own()).reduce((sum, { fileCount }) => sum + fileCount, 0);
      await choose(electronApp);
      await page.getByRole('button', { name: 'Back Up My Samples…' }).click();
      await choose(electronApp, zip);
      await page.getByRole('button', { name: 'Back Up My Samples…' }).click();
      await expect(status(/^Backed up to .*mine\.zip/)).toBeVisible();
      expect(readFileSync(zip).subarray(0, 2).toString()).toBe('PK');
      rmSync(source, { recursive: true });

      await row.getByRole('button', { name: 'Remove' }).click();
      await expect(page.getByText('Your songs keep their own copies of its sounds.')).toBeVisible();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      expect(await files(), 'not without a yes').toBe(3);
      await row.getByRole('button', { name: 'Remove' }).click();
      await page.getByRole('button', { name: 'Remove anyway' }).click();
      await expect(status(`Removed ${name}.`)).toBeVisible();
      expect(await files()).toBe(0);

      await page.getByRole('button', { name: 'Restore…' }).click();
      await expect(status(/^Restored 1 pack\(s\)/)).toBeVisible();
      await expect(row).toContainText('3 files');
      await page.getByRole('button', { name: 'Restore…' }).click();
      await expect(status(/^Restored 0 pack\(s\), skipped [1-9]\d* already present/)).toBeVisible();
      expect(await files()).toBe(3);

      const broken = info.outputPath('broken.zip');
      writeFileSync(broken, 'PK but not a zip');
      await choose(electronApp, broken);
      await page.getByRole('button', { name: 'Restore…' }).click();
      await expect(status(/^The backup was not brought back\./)).toBeVisible();
      await row.getByRole('button', { name: 'Remove' }).click();
      await page.getByRole('button', { name: 'Remove anyway' }).click();
      await expect(row).toBeHidden();
    });
  }
});
