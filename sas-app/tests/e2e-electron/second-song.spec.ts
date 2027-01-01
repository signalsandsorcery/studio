import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { nameNewProject } from '../flows/project-menu';
import { openPanel, project, standsStill, SYNTH, tracks } from '../flows/studio-page';
import { engine } from './engine-call';
import { expect, test } from './fixtures/electron-fixture';
import { isolatedWithPlugins } from './isolated-profile';
import { scanned, soundsAreHere, windowsOf } from './plugins';
import { standIn, standInInput } from './stand-in-input';
import { heard, master, panel, play, readWav, silent, tool, type Studio } from './tones';

/*
 * The second song of a session, begun and opened from the project menu in the same window, as a musician does; and the
 * first one again after it. The other specs make each song under a new page, which sets up everything anew: a panel that
 * loses touch when the song changes looks sound there. Here nothing is loaded again.
 */

const RECORDER = '@signalsandsorcery/recorder';
const ANSWERS = join(tmpdir(), 'second-song-answers.json');
type Song = { name: string; path: string; sceneId: string; id: string };

const menu = async (page: Page, item: string): Promise<void> => {
  await page.getByTitle('Project options').click();
  await page.getByRole('button', { name: item, exact: true }).click();
};
const now = async (page: Page) => await project(page).catch(() => null) as unknown as { path: string; name: string; active_scene_id: string } | null;

/** New Project, in the menu; then a described scene of one bar, two seconds long. */
async function begin(page: Page, name: string): Promise<Song> {
  const before = (await now(page))?.path;
  // With no song open the app asks for one, and its own New button begins the first.
  const chooser = page.getByTestId('project-binding-modal');
  if (await chooser.isVisible()) await chooser.getByRole('button', { name: /new project/i }).click();
  else {
    await menu(page, 'New Project...');
    await nameNewProject(page, name);
  }
  await expect.poll(async () => { const path = (await now(page))?.path; return !!path && path !== before; }).toBe(true);
  const { path, active_scene_id: sceneId } = (await now(page))!;
  // A new length takes the chords away, so it comes first.
  await tool(page, 'scene_set_bars', { sceneId, barLength: 1, nonce: name });
  await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C', genre: 'house', nonce: name });
  return { name, path, sceneId, id: '' };
}

/** Open..., in the menu. */
async function open(page: Page, app: ElectronApplication, song: Song): Promise<void> {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog;
  }, song.path);
  await menu(page, 'Open...');
  await expect.poll(async () => (await now(page))?.path).toBe(song.path);
  await expect.poll(async () => (await now(page))?.active_scene_id).toBe(song.sceneId);
}

/** Every file of a saved project, by its content. */
const content = (path: string): string => {
  const hash = createHash('sha256');
  for (const name of (readdirSync(path, { recursive: true }) as string[]).sort()) {
    try { hash.update(name).update(readFileSync(join(path, name))); } catch { /* a folder */ }
  }
  return hash.digest('hex');
};

test.describe('The second song of a session, in the same window', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');

  test.beforeAll(() => {
    process.env.MOCK_LLM_BACKEND = '1'; process.env.MOCK_LLM_FIXTURE_FILE = ANSWERS;
    writeFileSync(ANSWERS, JSON.stringify({ answers: [{ when: 'Select the best Surge XT preset category', content: 'Keys' }, { when: '', content: JSON.stringify({
      meta: { role: 'keys', key: 'C', mode: 'major', bars: 1, time_signature: '4/4', swing: 0 },
      notes: Array.from({ length: 4 }, (_, beat) => ({ pitch: 60, start_qn: beat, dur_qn: 0.9, vel: 100, startBeat: beat, durationBeats: 0.9, velocity: 100 })) }) }] }));
  });
  test.afterAll(() => { delete process.env.MOCK_LLM_BACKEND; delete process.env.MOCK_LLM_FIXTURE_FILE; });

  test('everything a musician does each day works in it as in the first, and in the first again', async ({ page, electronApp }, info) => {
    test.setTimeout(170_000);
    soundsAreHere(); // without them the Synth panel adds no track
    page.setDefaultTimeout(10_000);
    const failed: string[] = [];
    const step = async (what: string, act: () => Promise<void>): Promise<void> => {
      // eslint-disable-next-line no-control-regex -- the colours of the terminal
      await act().catch((error: Error) => { failed.push(`${what}: ${error.message.replace(/\x1b\[[0-9;]*m/g, '').split('\n').slice(0, 6).join(' ')}`); });
      console.log(`MEASURED ${what} ${failed.at(-1)?.startsWith(`${what}:`) ? failed.at(-1) : 'ok'}`);
      if (await page.getByTestId('deck-play-button').first().getAttribute('title').then(title => /stop/i.test(title ?? ''), () => false)) await play(page);
    };
    await standInInput(electronApp, info.outputPath('store'));
    expect((await page.evaluate(id => (window as any).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
    const recorder = page.getByTestId('recorder-panel');
    const row = (song: Song) => page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${song.id}"]`);
    const boundaries = async () => (await standIn(electronApp)).calls.filter(call => call === 'boundary').length;

    const addTrack = async (song: Song) => {
      await openPanel(page, 'synths');
      // Until the page has heard that the scene is described, half a second, this button opens the Contract.
      await expect(page.getByTestId('import-from-scene-synth-button')).toBeEnabled();
      await page.getByTestId('add-synth-track-button').click();
      await expect.poll(() => tracks(page).then(all => all.length), { timeout: 30_000 }).toBe(1);
      song.id = (await tracks(page))[0]!.id;
      await expect(row(song)).toBeVisible();
    };
    const everyday = async (song: Song, round: string) => {
      const before = content(song.path);
      const it = (what: string, act: () => Promise<void>) => step(`${round}, ${what}`, act);
      if (!song.id) await addTrack(song);
      await it('Create', async () => {
        await openPanel(page, 'synths');
        await row(song).getByTestId('sdk-prompt-input').fill(`steady keys ${round}`);
        await row(song).getByTestId('sdk-generate-button').click();
        await expect.poll(async () => JSON.stringify(await panel(page, SYNTH, song.sceneId, 'readMidiNotes', song.id)).match(/pitch/g)?.length ?? 0, { timeout: 20_000 }).toBeGreaterThan(3);
        // A generated part arrives muted, a moment after its notes, and the musician lets it sound.
        await row(song).getByTitle('Unmute track').click({ timeout: 20_000 });
        await expect(row(song).getByTestId('sdk-mute-button')).toHaveAttribute('title', 'Mute track');
        await play(page);
        expect((await heard(page)).level, 'it is heard').toBeGreaterThan(-60);
      });
      await it('the meter', async () => {
        await openPanel(page, 'synths');
        await play(page);
        await expect.poll(() => page.getByTestId(`sdk-track-meter-bar-${song.id}`).evaluate(bar =>
          Math.max(...[...bar.querySelectorAll('div')].map(({ style }) => (/%$/.test(style.left) ? parseFloat(style.left) : 0)))), { timeout: 8000 }).toBeGreaterThan(20);
      });
      await it('the plug-in\'s window', async () => {
        const { name } = (await tracks(page)).find(({ id }) => id === song.id)!, { pid } = await engine('plugin.getHostState');
        await tool(page, 'instrument_open_editor', { track: name, nonce: round });
        await expect.poll(() => windowsOf(pid)).toBe(1);
        await tool(page, 'instrument_close_editor', { track: name, nonce: round });
        await expect.poll(() => windowsOf(pid)).toBe(0);
      });
      await it('Mute and Undo', async () => {
        await openPanel(page, 'synths');
        await play(page);
        await expect.poll(() => master(page)).toBeGreaterThan(-60);
        await row(song).getByTestId('sdk-mute-button').click();
        await silent(page, 'muted');
        await page.keyboard.press('ControlOrMeta+z');
        await expect.poll(() => master(page), 'Undo').toBeGreaterThan(-60);
        await expect(row(song).getByTestId('sdk-mute-button')).toHaveAttribute('title', 'Mute track');
      });
      await it('Freeze', async () => {
        await openPanel(page, 'synths');
        const frozen = async () => (await panel(page, SYNTH, song.sceneId, 'getTrackFreezeState', song.id) as { frozen: boolean }).frozen;
        await row(song).getByTestId('sdk-fx-button').click();
        await row(song).getByTestId('sdk-drawer-tab-freeze').click();
        await row(song).getByTestId('sdk-freeze-primary').click();
        await expect.poll(frozen, { timeout: 20_000 }).toBe(true);
        await expect(row(song).getByTestId('sdk-track-freeze-badge')).toBeVisible();
        await play(page);
        expect((await heard(page)).level, 'frozen').toBeGreaterThan(-60);
        await play(page);
        await row(song).getByTestId('sdk-freeze-primary').click();
        await expect.poll(frozen).toBe(false);
        await row(song).getByTestId('sdk-fx-button').click();
      });
      await it('Record', async () => {
        await openPanel(page, 'recorder');
        const takes = recorder.getByTestId('recorder-take-row'), before = await takes.count(), cut = await boundaries();
        await recorder.getByTestId('recorder-record-button').click();
        await expect.poll(boundaries, { timeout: 20_000 }).toBe(cut + 1);
        await page.waitForTimeout(500);
        await recorder.getByTestId('recorder-stop-button').click();
        await expect(takes).toHaveCount(before + 2, { timeout: 15_000 });
        await expect(recorder.getByTestId('recorder-error')).toHaveCount(0);
      });
      const sections = page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]');
      await it('Arrange', async () => {
        const show = page.getByRole('button', { name: 'Show arranger' });
        if (await show.count()) await show.click();
        const start = page.getByTestId('arrangement-start');
        if (await start.count()) await start.click();
        await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging', { timeout: 30_000 });
        await standsStill(sections.first());
        const before = await sections.count();
        const { x, y, width, height } = (await sections.first().boundingBox())!;
        await page.mouse.click(x + width / 4, y + height / 2);
        await page.keyboard.press('ControlOrMeta+d');
        await expect(sections).toHaveCount(before + 1, { timeout: 10_000 });
        await page.getByTestId('arrangement-play').click();
        await expect.poll(() => master(page), 'the song is heard').toBeGreaterThan(-60);
        await page.getByTestId('arrangement-play').click();
      });
      await it('Export', async () => {
        const dir = info.outputPath(`export ${round}`);
        mkdirSync(dir);
        await page.getByTestId('arrangement-export').click();
        await page.getByTestId('export-destination').fill(dir);
        await page.getByTestId('export-start').click();
        await expect(page.getByTestId('export-done')).toContainText('Exported', { timeout: 40_000 });
        const wavs = (readdirSync(dir, { recursive: true }) as string[]).filter(name => name.endsWith('.wav'));
        expect(wavs.length).toBeGreaterThan(0);
        for (const name of wavs) expect(readWav(join(dir, name)).left.some(v => Math.abs(v) > 0.005), name).toBe(true);
      });
      await page.keyboard.press('Escape');
      const close = page.getByTestId('export-done').getByRole('button', { name: /close|done/i });
      if (await close.count()) await close.first().click();
      await page.evaluate(() => (window as unknown as Studio & { electronAPI: { arrangement: { stop(b: boolean): Promise<unknown> } } }).electronAPI.arrangement.stop(true));
      const hide = page.getByRole('button', { name: 'Hide arranger' });
      if (await hide.count()) await hide.click();
      await it('autosave', () => expect.poll(() => content(song.path), { timeout: 15_000 }).not.toBe(before));
    };

    const one = await begin(page, 'one');
    await scanned(page);
    await addTrack(one);
    const two = await begin(page, 'two');
    const untouched = content(one.path);
    await everyday(two, 'the second song');
    expect.soft(content(one.path), 'the first song\'s file is as it was').toBe(untouched);
    const takes = await recorder.getByTestId('recorder-take-row').count();
    await open(page, electronApp, one);
    const second = content(two.path);
    await everyday(one, 'the first song again');
    expect.soft(content(two.path), 'and the second\'s').toBe(second);
    await open(page, electronApp, two);
    await step('the second song opened again', async () => {
      await openPanel(page, 'recorder');
      await expect(recorder.getByTestId('recorder-take-row')).toHaveCount(takes);
      await play(page);
      expect((await heard(page)).level).toBeGreaterThan(-60);
    });
    expect(failed).toEqual([]);
  });
});
