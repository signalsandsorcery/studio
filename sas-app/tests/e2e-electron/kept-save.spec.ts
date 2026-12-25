import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { project } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, PARTS, tool, twoSaves, type Studio } from './tones';

/** The last save of a project is damaged: its files are kept, and the notice shows the folder they are in. */
test.describe('The files of a damaged last save, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('they are in the project\'s trash as they were, and the button of the notice shows that folder', async ({ page, electronApp }, info) => {
    const { ids } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    const { path } = await project(page) as unknown as { path: string };
    await twoSaves(page, ids[0]!);
    await tool(page, 'project_close', {});
    const damaged = `${readFileSync(join(path, 'project.json'), 'utf8')} `;
    const newest = readFileSync(join(path, 'manifest.json'), 'utf8');
    writeFileSync(join(path, 'project.json'), damaged);

    // The real call would open a window of the file manager on whoever sits here: only that call is answered here.
    await electronApp.evaluate(({ shell }) => {
      shell.openPath = async (folder: string) => { (globalThis as { shown?: string }).shown = folder; return ''; };
    });
    const opened = await page.evaluate((folder) => (window as unknown as Studio).electronAPI.tools.execute('project_open', { path: folder, nonce: Math.random() }), path);
    expect(opened.result?.success).toBe(true);
    const state = await tool(page, 'project_get_status', { nonce: Math.random() });
    const { notice } = (state.notices as { kind: string; notice: { keptAside?: string[]; keptIn?: string } }[]).find(({ kind }) => kind === 'fellBack')!;
    const kept = (notice.keptAside ?? []).map((file) => join(path, file));
    expect(kept.length).toBeGreaterThan(1);
    expect(kept.every((file) => existsSync(file))).toBe(true);
    const contents = kept.map((file) => readFileSync(file, 'utf8'));
    expect(contents, 'the song as the last save left it, damage and all').toContain(damaged);
    expect(contents, 'and the list of its files').toContain(newest);

    const said = page.getByText(/What could be copied of the damaged save is in the project's trash folder for 30 days/);
    await expect(said).toBeVisible();
    const button = page.getByRole('button', { name: /^(Reveal in Finder|Show in Explorer|Show in folder)$/ });
    await button.click();
    await expect.poll(() => electronApp.evaluate(() => (globalThis as { shown?: string }).shown)).toBe(join(path, 'trash'));
    await expect(said, 'it stays until somebody closes it').toBeVisible();

    await tool(page, 'project_save', { nonce: Math.random() });
    expect(kept.every((file) => existsSync(file)), 'the next save leaves them').toBe(true);
  });
});
