import { existsSync } from 'node:fs';
import type { ElectronApplication, Page } from '@playwright/test';
import { APP_DISPLAY_NAME } from '../../src/shared/constants/app-display-name';
import { apiReady, openPanel, project, standsStill, SYNTH } from '../flows/studio-page';
import { arrangement, arrangeSong, box } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { MAC, MOD, WINDOWS } from './this-computer';
import { choose, compose, heard, master, panel, PARTS, silent, tool } from './tones';

/** Every entry of the menu bar and every key that Studio lists, once, judged by what it does. */

/** What the system does by itself; Studio only names it. */
const BY_THE_SYSTEM = !MAC ? [WINDOWS ? 'Exit' : 'Quit', 'Minimize', 'Zoom', 'Close', 'Toggle Full Screen'] : [`About ${APP_DISPLAY_NAME}`, 'Services', `Hide ${APP_DISPLAY_NAME}`, 'Hide Others', 'Show All', `Quit ${APP_DISPLAY_NAME}`, 'Bring All to Front', 'Zoom',
  'Close Window', 'Minimize', 'Toggle Full Screen'] // window-entries.spec.ts chooses these three
const HERE = ['Export Song for the Player…', 'Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Paste Linked Copies', 'Duplicate', 'Delete', 'Split', 'Join', 'Select All',
  ...(WINDOWS ? [] : ['Stop Recording']), // recorder.spec.ts presses it
  'Reload', 'Force Reload', 'Toggle Developer Tools', 'Actual Size', 'Zoom In', 'Zoom Out'];

const windowIs = (app: ElectronApplication, what: 'isVisible' | 'isMinimized' | 'isFullScreen'): Promise<boolean> =>
  app.evaluate(({ BrowserWindow }, what) => BrowserWindow.getAllWindows()[0]![what](), what);

test.describe('Menus and keys in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('the menu bar holds what is tried here and nothing else; Undo, Redo and the text commands do what they say', async ({ page, electronApp }, info) => {
    const labels = await electronApp.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.flatMap(menu => menu.submenu?.items ?? []).filter(item => item.type !== 'separator' && item.visible).map(item => item.label));
    expect([...new Set(labels)].sort()).toEqual([...new Set([...BY_THE_SYSTEM, ...HERE])].sort());

    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await openPanel(page, 'synths');
    const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${ids[0]}"]`);
    const mute = row.getByTestId('sdk-mute-button');
    await mute.click();
    await expect(mute).toHaveAttribute('title', 'Unmute track');
    await choose(electronApp, 'Undo');
    await expect(mute, 'Undo takes back the change of the song').toHaveAttribute('title', 'Mute track');
    await choose(electronApp, 'Redo');
    await expect(mute, 'and Redo makes it again').toHaveAttribute('title', 'Unmute track');

    const clipboard = await electronApp.evaluate(({ clipboard }) => clipboard.readText());
    try {
      const prompt = row.getByTestId('sdk-prompt-input');
      const holds = (words: string, what: string) => expect(prompt, what).toHaveValue(words);
      await prompt.click();
      await prompt.pressSequentially('warm');
      await choose(electronApp, 'Select All');
      await choose(electronApp, 'Copy');
      await choose(electronApp, 'Delete'); await holds('', 'Delete');
      await choose(electronApp, 'Paste'); await holds('warm', 'Paste');
      await choose(electronApp, 'Select All');
      await choose(electronApp, 'Cut'); await holds('', 'Cut');
      await choose(electronApp, 'Undo'); await holds('warm', 'Undo in a text field is about the text');
      await choose(electronApp, 'Redo'); await holds('', 'Redo too');
      await expect(mute, 'and not about the song').toHaveAttribute('title', 'Unmute track');
    } finally { await electronApp.evaluate(({ clipboard }, text) => clipboard.writeText(text), clipboard); }
    expect(await panel(page, SYNTH, sceneId, 'getPluginTracks')).toHaveLength(1);
  });

  test('the Edit menu in the Arranger: copy, paste, linked copies, duplicate, split, join, cut, delete, select all, Undo and Redo', async ({ page, electronApp }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name));
    const pane = page.getByTestId('arrangement-pane');
    const sections = pane.locator('[data-sas-part="instance"]');
    await expect(sections).toHaveCount(2);
    // The one entry of the File menu that is Studio's own: the export with the song for the player ticked, and nothing begun.
    await choose(electronApp, 'Export Song for the Player…');
    await expect(page.getByTestId('export-song')).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('export-song')).toHaveCount(0);
    await standsStill(sections.last());
    const press = async (which: 'first' | 'last') => { const b = await box(sections[which]()); await page.mouse.click(b.x + b.width / 4, b.y + b.height / 2); };
    type Doc = Awaited<ReturnType<typeof arrangement>>;
    /** The command changes the arrangement; the menu's Undo gives back what was there and its Redo the change. */
    const does = async (label: string, holds: (now: Doc, before: Doc) => void) => {
      const before = await arrangement(page);
      await choose(electronApp, label);
      await expect.poll(() => arrangement(page), `${label} changes the arrangement`).not.toEqual(before);
      const after = await arrangement(page);
      holds(after, before);
      await choose(electronApp, 'Undo');
      await expect.poll(() => arrangement(page), `Undo after ${label}`).toEqual(before);
      await choose(electronApp, 'Redo');
      await expect.poll(() => arrangement(page), `Redo after ${label}`).toEqual(after);
    };
    const count = (doc: Doc) => Object.keys(doc.instances).length;
    await press('first');
    await does('Duplicate', (now, before) => expect(count(now)).toBe(count(before) + 1));
    await press('first');
    await choose(electronApp, 'Copy');
    await does('Paste', (now, before) => expect(count(now)).toBe(count(before) + 1));
    await does('Paste Linked Copies', (now, before) => {
      expect(count(now)).toBe(count(before) + 1);
      expect(Object.keys(now.variants).length, 'a linked copy shares its content').toBe(Object.keys(before.variants).length);
    });
    await press('last');
    await does('Cut', (now, before) => expect(count(now)).toBe(count(before) - 1));
    await press('last');
    await does('Delete', (now, before) => expect(count(now)).toBe(count(before) - 1));

    // A clip of the first section, split at the playhead and joined again.
    const first = await box(sections.first());
    const track = await box(pane.locator(`[data-sas-part="track"][data-track-id="${song.tracks.A}"]`));
    const ruler = await box(pane.locator('[data-sas-part="ruler"]'));
    const y = track.y + track.height / 2;
    await page.mouse.click(first.x + first.width * 0.3, y);
    await page.mouse.click(first.x + first.width / 2, ruler.y + ruler.height / 2);
    await does('Split', () => undefined);
    await page.mouse.click(first.x + first.width * 0.25, y);
    await page.keyboard.down('Shift');
    await page.mouse.click(first.x + first.width * 0.75, y);
    await page.keyboard.up('Shift');
    await does('Join', () => undefined);
    await press('first');
    await choose(electronApp, 'Select All');
    await does('Delete', now => expect(count(now), 'Select All had chosen every section').toBe(0));
  });

  test('a scene without a description offers its field; the cursor stays with a musician who has gone on to the Arranger', async ({ page, electronApp }, info) => {
    await arrangeSong(page, name => info.outputPath(name));
    const empty = String((await tool(page, 'scene_create', { name: 'Empty' })).sceneId);
    const sections = page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]');
    await expect(sections).toHaveCount(2);
    await standsStill(sections.last());
    const row = page.locator(`[data-scene-id="${empty}"]`).first(), field = page.getByRole('textbox', { name: 'Describe your scene' });
    await row.click();
    await expect(field, 'nobody went elsewhere').toBeFocused();
    await page.locator('[data-scene-id]').first().click();
    await page.waitForTimeout(1_000);
    const b = await box(sections.first());
    await row.click();
    await page.mouse.click(b.x + b.width / 4, b.y + b.height / 2);
    await page.waitForTimeout(1_200);
    await expect(field).not.toBeFocused();
    await choose(electronApp, 'Duplicate');
    await expect(sections, 'the menu still works on the arrangement').toHaveCount(3);
  });

  test('View and Window: the size, a reload and a closed window leave the song as it is', async ({ page, electronApp }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const itself = (what: 'close' | 'minimize' | 'restore') => electronApp.evaluate(({ BrowserWindow }, what) => BrowserWindow.getAllWindows()[0]![what](), what);
    const wide = (on: boolean) => electronApp.evaluate(({ BrowserWindow }, on) => BrowserWindow.getAllWindows()[0]!.setFullScreen(on), on);
    await wide(true); await expect.poll(() => windowIs(electronApp, 'isFullScreen')).toBe(true);
    await page.waitForTimeout(1_500); // macOS refuses to turn back while the window still moves
    await wide(false); await expect.poll(() => windowIs(electronApp, 'isFullScreen')).toBe(false);
    await page.waitForTimeout(1_500);
    const zoom = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getZoomLevel());
    const usual = await zoom();
    await choose(electronApp, 'Zoom In'); await expect.poll(zoom).toBeGreaterThan(usual);
    await choose(electronApp, 'Actual Size'); await expect.poll(zoom).toBe(0);
    await choose(electronApp, 'Zoom Out'); await expect.poll(zoom).toBeLessThan(0);
    await choose(electronApp, 'Actual Size'); await expect.poll(zoom).toBe(0);

    for (const label of ['Reload', 'Force Reload']) {
      await page.evaluate(() => { (window as unknown as { was?: true }).was = true; });
      await choose(electronApp, label);
      await expect.poll(() => page.evaluate(() => (window as unknown as { was?: true }).was === undefined).catch(() => false), `${label} loads the page again`).toBe(true);
      await apiReady(page);
      expect(((await panel(page, SYNTH, sceneId, 'getPluginTracks')) as { id: string }[]).map(({ id }) => id)).toEqual(ids);
    }
    const tools = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.isDevToolsOpened());
    await choose(electronApp, 'Toggle Developer Tools'); await expect.poll(tools).toBe(true);
    await choose(electronApp, 'Toggle Developer Tools'); await expect.poll(tools).toBe(false);

    await itself('minimize'); await expect.poll(() => windowIs(electronApp, 'isMinimized')).toBe(true);
    await itself('restore');
    await expect.poll(() => windowIs(electronApp, 'isMinimized')).toBe(false);

    await page.getByTestId('deck-play-button').first().click();
    await expect.poll(() => master(page)).toBeGreaterThan(-40);
    if (!MAC) { // the window is the app: closing it ends Studio
      await tool(page, 'project_save', {});
      const app = electronApp.process();
      await itself('close').catch(() => undefined);
      await expect.poll(() => app.exitCode, { timeout: 30_000, message: 'Studio ends' }).toBe(0);
      return;
    }
    await itself('close');
    await expect.poll(() => windowIs(electronApp, 'isVisible')).toBe(false);
    await page.waitForTimeout(300);
    expect((await heard(page, 1.5)).level, 'a closed window is silent').toBeLessThan(-60);
    await electronApp.evaluate(({ app }) => { app.emit('activate'); }); // a click in the Dock
    await expect.poll(() => windowIs(electronApp, 'isVisible')).toBe(true);
    await expect.poll(async () => { await page.getByTestId('deck-play-button').first().click(); await page.waitForTimeout(1_500); return master(page); }, 'and plays again when it is back').toBeGreaterThan(-40);
  });

  test('every key that Studio lists does what the list says', async ({ page, electronApp }, info) => {
    const { ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await openPanel(page, 'synths');
    await page.keyboard.press(`${MOD}+/`);
    const help = page.getByTestId('keyboard-shortcuts');
    await expect(help).toBeVisible();
    // The keys of an editor stand in a section of their own; the editors' own page tests press them.
    const editor = (name: string) => help.getByRole('region', { name }).locator('kbd').allTextContents();
    expect(await editor('In the piano roll')).toEqual(['← → ↑ ↓', '⇧ ↑ ↓', 'Enter', `${MAC ? '⌥' : 'Alt'} ← → ↑ ↓`, '⇧ ← →']);
    expect(await editor('In the Arranger')).toEqual(['← →', '⇧ ← →', 'Home End', `${MAC ? '⌥' : 'Alt'} ← →`, 'F2', 'Delete']);
    const listed = (await help.locator('kbd').allTextContents()).slice(0, -12); // those eleven, and the sentence under the list
    expect(listed).toEqual(MAC ? ['⌘,', '⌘/', '⌘⇧R', '⌘S', '⌘⇧S', '⌘O', '⌘Z', '⌘⇧Z', 'Esc', '⌘⌥↑ ⌘⌥↓', 'Space', 'Space Space']
      : ['Ctrl+,', 'Ctrl+/', 'Ctrl+⇧+R', 'Ctrl+S', 'Ctrl+⇧+S', 'Ctrl+O', 'Ctrl+Z', 'Ctrl+⇧+Z', 'Esc', 'Ctrl+Alt+↑ Ctrl+Alt+↓', 'Space', 'Space Space']);
    await page.keyboard.press('Escape');
    await expect(help, 'Esc closes').toHaveCount(0);

    await page.keyboard.press(`${MOD}+,`);
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);

    const mute = page.locator(`[data-track-id="${ids[0]}"]`).getByTestId('sdk-mute-button').first();
    await mute.click();
    await expect(mute).toHaveAttribute('title', 'Unmute track');
    await page.keyboard.press(`${MOD}+z`);
    await expect(mute).toHaveAttribute('title', 'Mute track');
    await page.keyboard.press(`${MOD}+Shift+z`);
    await expect(mute).toHaveAttribute('title', 'Unmute track');
    await page.keyboard.press(`${MOD}+z`);
    await expect(mute).toHaveAttribute('title', 'Mute track');

    await page.keyboard.press(`${MOD}+s`);
    await expect(page.getByText('Project Saved').first()).toBeVisible();
    const { path } = await project(page) as unknown as { path: string };
    const copy = info.outputPath('Copy.sasproject');
    await electronApp.evaluate(({ dialog }, [copy, first]) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: copy })) as typeof dialog.showSaveDialog;
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [first] })) as typeof dialog.showOpenDialog;
    }, [copy, path] as const);
    const bound = async () => ((await project(page).catch(() => null)) as { path?: string } | null)?.path;
    await page.keyboard.press(`${MOD}+Shift+s`);
    await expect.poll(bound, 'Save As goes on in the copy').toBe(copy);
    expect(existsSync(copy)).toBe(true);
    await page.keyboard.press(`${MOD}+o`);
    await expect.poll(bound, 'Open').toBe(path);

    await page.keyboard.press('Space');
    await expect.poll(() => master(page), 'Space plays').toBeGreaterThan(-40);
    await page.waitForTimeout(500);
    await page.keyboard.press('Space');
    await silent(page, 'and stops');

    const arranger = page.getByTestId('workstation-row-arrangement');
    const height = async () => Math.round((await box(arranger)).height);
    const low = await height();
    await page.keyboard.press(`${MOD}+Alt+ArrowUp`);
    await expect.poll(height, 'the Arranger grows').toBeGreaterThan(low);
    await page.keyboard.press(`${MOD}+Alt+ArrowDown`);
    await expect.poll(height, 'and shrinks').toBe(low);

    // Last: the connection is made again, and the song still plays.
    await page.keyboard.press(`${MOD}+Shift+r`);
    await page.waitForTimeout(1_000);
    await tool(page, 'dsl_play', { nonce: Math.random() });
    await expect.poll(() => master(page)).toBeGreaterThan(-40);
  });
});
