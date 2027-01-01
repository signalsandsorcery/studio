import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { openPanel, project } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, damageLastSave, PARTS, tool, twoSaves, type Studio } from './tones';

/** The last save of a project is damaged: Studio opens the one before it, and says so to the musician and to an agent. */

const SAID = /The last save of this project was damaged\. .* opened the one before it, from \w+ \d+.*, and brought back 1 edit made after it\. /;

test.describe('A project whose last save is damaged, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  const status = (page: Page) => tool(page, 'project_get_status', { nonce: Math.random() });

  test('it opens at the save before, and that is said until somebody closes the notice', async ({ page }, info) => {
    const { ids } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    const { path } = await project(page) as unknown as { path: string };
    await twoSaves(page, ids[0]!);
    const manifest = () => JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as { generation: number; savedAt: string };
    await tool(page, 'project_close', {});
    const last = manifest();
    const before = JSON.parse(readFileSync(join(path, 'manifest.prev.json'), 'utf8')) as { generation: number; savedAt: string };
    expect(before.generation).toBeLessThan(last.generation);
    damageLastSave(path);

    const opened = await page.evaluate((folder) => (window as unknown as Studio).electronAPI.tools.execute('project_open', { path: folder, nonce: Math.random() }), path);
    console.log('MEASURED older save', JSON.stringify({ last: last.generation, before: before.generation, answer: opened.result }));
    expect(opened.result?.success).toBe(true);
    expect(opened.result?.changes?.warnings, 'an agent reads it in the answer').toEqual([expect.stringMatching(SAID)]);
    expect(((await status(page)).notices as { kind: string; notice: { savedAt?: string }; banner: { message: string } }[]).filter(({ kind }) => kind === 'fellBack'), 'and later in the state of the project')
      .toEqual([expect.objectContaining({ notice: expect.objectContaining({ savedAt: before.savedAt }), banner: expect.objectContaining({ message: expect.stringMatching(SAID) }) })]);

    const notice = page.getByText(SAID).first();
    await expect(notice, 'the musician reads it').toBeVisible();
    await page.waitForTimeout(17_000); // longer than any notice stays that goes by itself
    await expect(notice, 'it does not go by itself').toBeVisible();
    await notice.locator('xpath=ancestor::*[.//button[@aria-label="Close"]][1]').getByRole('button', { name: 'Close' }).click();
    await expect(notice).toHaveCount(0);

    await openPanel(page, 'synths');
    const row = page.getByTestId('accordion-section-synths').getByTestId('sdk-track-row').first();
    await expect(row, 'the edit after that save is there too').toContainText('Name of the last save');
    await tool(page, 'project_save', { nonce: Math.random() });
  });

  // A close writes down the list of actions without another save, so the save before stays one with another song.
  test('saved, then closed, then the song file is damaged: the save before opens', async ({ page }, info) => {
    const { ids } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    const { path } = await project(page) as unknown as { path: string };
    for (const name of ['Name of the older save', 'Name of the last save']) {
      await tool(page, 'dsl_track_rename', { trackId: ids[0], name });
      await tool(page, 'project_save', { nonce: Math.random() });
    }
    await tool(page, 'project_close', {});
    damageLastSave(path);
    const opened = await page.evaluate((folder) => (window as unknown as Studio).electronAPI.tools.execute('project_open', { path: folder, nonce: Math.random() }), path);
    expect(opened.result?.changes?.warnings).toEqual([expect.stringMatching(SAID)]);
    // It can be worked on.
    await tool(page, 'dsl_track_rename', { trackId: ids[0], name: 'Name after it' });
    await tool(page, 'project_save', { nonce: Math.random() });
  });

  test('only the first of its two copies is damaged: the last save opens, whole and without a word', async ({ page }, info) => {
    const { ids } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    const { path } = await project(page) as unknown as { path: string };
    await twoSaves(page, ids[0]!);
    await tool(page, 'project_close', {});
    const song = join(path, 'project.json'), whole = readFileSync(song, 'utf8');
    test.skip(!existsSync(join(path, '.commit/prev', (JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as { files: Record<string, { sha256: string }> }).files['project.json']!.sha256)), 'This engine keeps no second copy yet');
    writeFileSync(song, `${whole} `);
    const opened = await tool(page, 'project_open', { path, nonce: Math.random() });
    expect(opened.warnings).toEqual([]);
    expect(readFileSync(song, 'utf8'), 'mended on the disk').toBe(whole);
    await openPanel(page, 'synths');
    await expect(page.getByTestId('accordion-section-synths').getByTestId('sdk-track-row').first()).toContainText('Name of the last save');
  });
});
