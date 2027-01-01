import { cpSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project } from '../flows/studio-page';
import { engine } from './engine-call';
import { isolated } from './isolated-profile';
import { compose, PARTS, tone, tool } from './tones';

/** A project whose last edits need a sound that is missing when it opens: they are set aside, and come back from the project menu. */

const bound = async (page: Page): Promise<string | undefined> => ((await project(page).catch(() => null)) as { path?: string } | null)?.path;
const clips = async (page: Page, trackId: string): Promise<number> =>
  ((await tool(page, 'project_document_read', { path: `track:${trackId}`, nonce: Math.random() })).track as { audioClips: unknown[] }).audioClips.length;

test.describe('Edits that were set aside, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('a sound that was missing is there again: what needs it is brought back from the project menu, and one Undo takes it out', async ({ page }, info) => {
    const { ids } = await compose(page, name => info.outputPath(name), [PARTS[0]!]);
    await tool(page, 'project_save', {});
    const home = (await bound(page))!;
    const sounds = (folder: string): string[] => readdirSync(join(folder, 'audio'));
    const before = sounds(home);
    const wav = info.outputPath('take.wav');
    writeFileSync(wav, tone(333, 0.1, 2));
    await engine('audio.addClip', { trackId: ids[0], filePath: wav, startTime: 0 });
    await expect.poll(() => clips(page, ids[0]!)).toBe(1);

    // As after a crash: the edit is in the project's log and not yet in its saved state; and its sound did not come along.
    const copy = info.outputPath('Half There.sasproject');
    const [take] = sounds(home).filter(name => !before.includes(name));
    expect(take, 'the sound is in the project').toBeTruthy();
    cpSync(home, copy, { recursive: true, filter: name => !name.endsWith('.lock') });
    renameSync(join(copy, 'audio', take!), info.outputPath(take!));
    await tool(page, 'project_open', { path: copy, nonce: Math.random() });
    await expect.poll(() => bound(page)).toBe(copy);
    expect(await clips(page, ids[0]!)).toBe(0);

    const list = page.getByTestId('set-aside-modal');
    const look = async (): Promise<void> => {
      await page.getByTitle('Project options', { exact: true }).click();
      await page.getByTestId('project-menu-set-aside').click();
      await expect(list.getByTestId('set-aside-edit').filter({ hasText: 'Add audio' })).toHaveCount(1);
    };
    await look();
    await expect(list.getByText('Its sound file is still missing.', { exact: false })).toBeVisible();
    await expect(list.getByTestId('set-aside-bring-back')).toBeDisabled();
    await page.screenshot({ path: info.outputPath('missing.png') });
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);

    renameSync(info.outputPath(take!), join(copy, 'audio', take!));
    await look();
    await page.screenshot({ path: info.outputPath('there.png') });
    expect(await clips(page, ids[0]!), 'looking brings nothing back').toBe(0);
    await list.getByTestId('set-aside-bring-back').click();
    await expect(list.getByTestId('set-aside-said')).toContainText('Brought back 1 edit. One Undo takes it out again.');
    await expect(list.getByText('It is back already.')).toBeVisible();
    await expect(list.getByTestId('set-aside-bring-back')).toBeDisabled();
    await page.screenshot({ path: info.outputPath('back.png') });
    expect(await clips(page, ids[0]!)).toBe(1);
    await list.getByRole('button', { name: 'Close', exact: true }).click();

    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.getByText('Bring back set-aside edits', { exact: false }).first(), 'Undo says what it took out').toBeVisible();
    await expect.poll(() => clips(page, ids[0]!)).toBe(0);
    // Redo, not a second press, is the way back from there.
    expect(await tool(page, 'project_set_aside_restore', {})).toMatchObject({ restored: [] });
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect.poll(() => clips(page, ids[0]!)).toBe(1);

    // It is saved as any edit is.
    await tool(page, 'project_save', { nonce: Math.random() });
    await tool(page, 'project_open', { path: home, nonce: Math.random() });
    await expect.poll(() => bound(page)).toBe(home);
    await tool(page, 'project_open', { path: copy, nonce: Math.random() });
    await expect.poll(() => bound(page)).toBe(copy);
    expect(await clips(page, ids[0]!)).toBe(1);
  });
});
