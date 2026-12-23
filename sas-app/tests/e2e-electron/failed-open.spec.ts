import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel, project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, heard, master, PARTS, play, tool, type Studio } from './tones';

/** A project that cannot be opened: the one that was open comes back as it was. */

const files = (folder: string): string[] => readdirSync(folder, { recursive: true }).map(name => join(folder, String(name))).filter(name => statSync(name).isFile());

const rest = (path: string): string[] => files(path).filter(name => !name.endsWith('/manifest.json'));

/** What is wrong with the project that is asked for, made on a copy of a good one. */
const FAULTS: readonly (readonly [what: string, spoil: (path: string) => void])[] = [
  ['nothing in it can be read', path => files(path).forEach(name => writeFileSync(name, 'not a project'))],
  // Studio reads the manifest before it closes the open project; what comes after it only the engine can see.
  ['only its manifest can be read', path => rest(path).forEach(name => writeFileSync(name, 'not a project'))],
  ['all but its manifest is cut in half', path => rest(path).forEach(name => { const all = readFileSync(name); writeFileSync(name, all.subarray(0, all.length >> 1)); })],
  ['all but its manifest is empty', path => rest(path).forEach(name => writeFileSync(name, ''))],
];

test.describe('A project that cannot be opened, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  const asked = (page: Page, path: string) => page.evaluate(async file => JSON.stringify(await (window as unknown as Studio).electronAPI.tools.execute('project_open', { path: file, nonce: Math.random() })), path);

  test('the project that was open comes back: its page, its sound, its Undo, and it can be changed and saved', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'project_save', {});
    const before = await project(page) as unknown as { id: string; path: string };
    const broken = FAULTS.map(([what, spoil], i) => {
      const path = info.outputPath(`Broken ${i}.sasproject`);
      cpSync(before.path, path, { recursive: true });
      spoil(path);
      return [what, path] as const;
    });
    await openPanel(page, 'synths');
    const rows = page.getByTestId('accordion-section-synths').getByTestId('sdk-track-row');
    await expect(rows).toHaveCount(1);
    for (const [what, path] of [...broken, ['it is not there', info.outputPath('Nowhere.sasproject')] as const]) {
      const name = `Named before ${what}`;
      await tool(page, 'dsl_track_rename', { trackId: ids[0], name });
      await play(page);
      await expect.poll(() => master(page), what).toBeGreaterThan(-60);
      const answer = await asked(page, path);
      expect(answer, `${what}: refused`).toContain('"success":false');
      expect(answer, `${what}: in words, not in the engine's codes`).toMatch(/This project is damaged: its file project\.json is missing or cannot be read\. Nothing in it was changed\. \\+"Untitled\\+" was reopened|That folder has no readable project manifest|No file at/);
      await expect.poll(async () => ((await project(page).catch(() => null)) as { id?: string } | null)?.id, { message: `${what}: the project from before is open` }).toBe(before.id);
      await expect(rows.first(), `${what}: with its last change, on the page`).toContainText(name);
      if ((await heard(page, 0.6)).level < -60) await play(page);
      await expect.poll(() => master(page), `${what}: and it is heard`).toBeGreaterThan(-60);
      await play(page);
      expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo())).ok, `${what}: Undo goes on`).toBe(true);
      await expect(rows.first()).not.toContainText(name);
      await tool(page, 'project_save', { nonce: Math.random() });
    }
    expect(existsSync(info.outputPath('Nowhere.sasproject')), 'nothing was made in its place').toBe(false);
    expect((await project(page)).active_scene_id).toBe(sceneId);
  });
});
