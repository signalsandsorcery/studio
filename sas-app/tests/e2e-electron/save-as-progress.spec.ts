import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readdirSync, writeSync } from 'node:fs';
import * as path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { project } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, panel, tool } from './tones';

/** Save As of a song with long recordings, to a place where its files are copied and not only named again: the window says how far it is, and Cancel ends it. */

const RECORDER = '@signalsandsorcery/recorder';
/** Together a little over an hour of stereo, about 770 MB. Several files: a single one of that size is refused as an import where a disk is slow. */
const [RATE, SECONDS, TAKES] = [48_000, 500, 8];

/** A take of its own for each number, no two seconds alike. */
function longTake(file: string, number: number): void {
  const size = RATE * SECONDS * 4;
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + size, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22); head.writeUInt32LE(RATE, 24); head.writeUInt32LE(RATE * 4, 28);
  head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(size, 40);
  const out = openSync(file, 'w');
  writeSync(out, head);
  const second = Buffer.alloc(RATE * 4);
  for (let s = 0; s < SECONDS; s += 1) {
    for (let i = 0; i < RATE * 2; i += 1) second.writeInt16LE(Math.round(3000 * Math.sin(i * (0.01 + (number * SECONDS + s) / 100_000))), i * 2);
    writeSync(out, second);
  }
  closeSync(out);
}

/** A folder where a copy is a copy. A Mac gives a file a second name in no time on one disk, so there it is another disk. */
async function elsewhere(info: TestInfo, work: (folder: string) => Promise<void>): Promise<void> {
  const folder = info.outputPath('elsewhere');
  mkdirSync(folder);
  if (process.platform !== 'darwin') return work(folder);
  const image = info.outputPath('elsewhere.sparseimage');
  const run = (...args: string[]) => execFileSync('hdiutil', args, { stdio: 'pipe' });
  run('create', '-quiet', '-size', '2g', '-type', 'SPARSE', '-fs', 'HFS+', '-volname', `Elsewhere${process.pid}`, image);
  run('attach', '-quiet', '-nobrowse', '-mountpoint', folder, image);
  try { await work(folder); } finally { run('detach', '-quiet', '-force', folder); }
}

type Watched = { savingSeen: string[]; savingWatch?: MutationObserver };
/** Writes down what the window says while it saves; with `cancel`, presses Cancel as soon as it says how far it is. */
const watch = (page: Page, cancel: boolean) => page.evaluate((press) => {
  const seen: string[] = [];
  const watched = window as unknown as Watched;
  watched.savingWatch?.disconnect();
  watched.savingSeen = seen;
  const look = (): void => {
    const said = document.querySelector('[data-testid="project-saving-progress"]')?.textContent;
    if (said && said !== seen.at(-1)) seen.push(said);
    const button = document.querySelector<HTMLButtonElement>('[data-testid="project-saving-cancel"]');
    if (press && said && button && !button.disabled) button.click();
  };
  watched.savingWatch = new MutationObserver(look);
  watched.savingWatch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
}, cancel);
const seen = (page: Page) => page.evaluate(() => (window as unknown as Watched).savingSeen);

test.describe('A long Save As in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('says how far it is, is ended by Cancel with nothing left, and goes to its end the next time', async ({ page, electronApp }, info) => {
    test.setTimeout(240_000);
    const { sceneId } = await compose(page, (name) => info.outputPath(name), [['synth', 480, 0.1]]);
    await page.evaluate((plugin) => (window as unknown as { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<unknown> } } }).electronAPI.pluginManager.setEnabled(plugin, true), RECORDER);
    let id = '';
    for (let number = 0; number < TAKES; number += 1) {
      ({ id } = await panel(page, RECORDER, sceneId, 'createTrack', { name: `Long take ${number + 1}`, role: 'vocals' }) as { id: string });
      const file = info.outputPath(`long-${number + 1}.wav`);
      longTake(file, number);
      await panel(page, RECORDER, sceneId, 'writeAudioClip', id, file);
    }
    await tool(page, 'project_save', {});
    const song = await project(page) as unknown as { id: string; path: string };

    await elsewhere(info, async (folder) => {
      const saveAs = async (name: string) => {
        await electronApp.evaluate(({ dialog }, to) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: to }); }, path.join(folder, name));
        const { id: open } = await project(page) as unknown as { id: string };
        return page.evaluate((from) => (window as unknown as { electronAPI: { binding: { saveProjectAs(id: string): Promise<{ success: boolean; cancelled?: boolean; error?: string }> } } })
          .electronAPI.binding.saveProjectAs(from), open);
      };
      const names = () => readdirSync(folder).filter((name) => !/^\.(Trashes|fseventsd|DS_Store|HFS)/.test(name));

      await watch(page, true);
      expect(await saveAs('Ended.sasproject')).toMatchObject({ success: false, cancelled: true });
      console.log('MEASURED said before Cancel:', JSON.stringify(await seen(page)));
      await expect(page.getByTestId('project-loading-overlay')).toHaveCount(0);
      expect(names(), 'nothing of the copy is left').toEqual([]);
      expect(await project(page)).toMatchObject({ id: song.id, path: song.path });
      // The song is worked on as before.
      await panel(page, RECORDER, sceneId, 'setTrackName', id, 'Still here');
      await tool(page, 'project_save', { nonce: 1 }); // throws when it is refused

      await watch(page, false);
      const [saved] = await Promise.all([saveAs('Whole.sasproject'),
        page.getByTestId('project-saving-progress').waitFor().then(() => page.screenshot({ path: info.outputPath('saving.png') }))]);
      expect(saved, saved.error).toMatchObject({ success: true });
      const said = await seen(page);
      console.log('MEASURED said until the end:', JSON.stringify(said));
      expect(said.some((words) => /^\d+ of \d+ MB$/.test(words)), said.join(' | ')).toBe(true);
      await expect(page.getByTestId('project-loading-overlay')).toHaveCount(0);
      expect(names()).toEqual(['Whole.sasproject']);
      expect(await project(page)).toMatchObject({ path: expect.stringContaining('Whole.sasproject') });
      await tool(page, 'project_close', {});
    });
  });
});
