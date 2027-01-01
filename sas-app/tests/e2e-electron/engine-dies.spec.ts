import { mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { apiReady, openPanel, project, SYNTH } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { engine, enginePid } from './engine-call';
import { expect, test } from './fixtures/electron-fixture';
import { isolated, isolatedWithPlugins } from './isolated-profile';
import { end, hold } from './this-computer';
import { allow, compose, heard, master, panel, PARTS, play, readWav, recordTheEngine, tool } from './tones';

/** The audio engine ends by itself while it works: what is heard, what the musician reads, what is on disk, and how soon it goes on. */

const RECORDER = '@signalsandsorcery/recorder';
/** Keeps every message the page shows from now on. */
const listen = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { said: string[] };
  w.said = [];
  new MutationObserver(all => { for (const { addedNodes } of all) for (const node of addedNodes) if (node instanceof HTMLElement) {
    for (const one of [node, ...node.querySelectorAll('*')]) if (/^(status|alert)$/.test(one.getAttribute('role') ?? '')) w.said.push(`${Math.round(performance.now())} ${(one as HTMLElement).textContent!.replace(/\s+/g, ' ')}`);
  } }).observe(document.body, { childList: true, subtree: true });
});
const said = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { said: string[] }).said);

/** Ends the engine by force; how long until it is another one, and until the song is back. */
async function endEngine(page: Page): Promise<{ engineMs: number; songMs: number }> {
  const pid = enginePid(), from = Date.now();
  expect(pid).toBeGreaterThan(1);
  end(pid);
  await expect.poll(() => { const other = enginePid(); return other > 1 && other !== pid; }, { timeout: 30_000, intervals: [50] }).toBe(true);
  const engineMs = Date.now() - from;
  await expect.poll(async () => (await said(page)).some(words => words.includes('Press Play to continue.')), { timeout: 30_000, intervals: [50] }).toBe(true);
  return { engineMs, songMs: Date.now() - from };
}

test.describe('The audio engine ends while it works, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);
  test.beforeAll(() => { process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { delete process.env.SAS_ENGINE_SIMULATED_INPUT; });

  test('while a scene plays, just after a change', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), PARTS);
    await listen(page);
    await play(page);
    const before = (await heard(page)).level;
    await tool(page, 'dsl_track_rename', { trackId: ids[0], name: 'Just now' });
    const took = await endEngine(page);
    const names = ((await tool(page, 'dsl_list_tracks', { nonce: 1 })).tracks as { name: string }[]).map(({ name }) => name);
    const playing = (await page.evaluate(() => (window as any).electronAPI.deck.getState('loop-a'))).data?.state?.isPlaying;
    const quiet = await master(page);
    await play(page);
    const after = (await heard(page)).level;
    console.log('MEASURED', JSON.stringify({ took, before, after }));
    expect(names, 'the change of a moment ago is kept').toEqual(['Just now', 'bass']);
    expect((await project(page) as unknown as { active_scene_id: string }).active_scene_id).toBe(sceneId);
    expect(playing, 'nothing plays by itself').toBe(false);
    expect(quiet).toBeLessThan(-60);
    expect(after, 'one press on Play, and it is as loud as before').toBeCloseTo(before, 0);
    expect((await said(page)).map(words => words.replace(/^\d+ /, ''))).toEqual([expect.stringContaining('Audio engine restarted'), expect.stringContaining('is back')]);
  });

  test('again and again, each time as soon as the song is back: Studio stops starting it, says so, and one press starts it', async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await listen(page);
    const back = async () => (await said(page)).filter(words => words.includes('Press Play to continue.')).length;
    const gaveUp = async () => (await said(page)).some(words => words.includes('The audio engine keeps stopping'));
    let ended = 0, last = 0;
    while (ended < 8 && !(await gaveUp())) {
      const pid = enginePid();
      if (pid > 1 && pid !== last && (ended === 0 || (await back()) >= ended)) { end(last = pid); ended++; }
      await page.waitForTimeout(100);
      if (ended >= 4) await page.waitForTimeout(1_000);
    }
    expect(ended, 'three new starts, not one after the other for ever').toBe(4);
    await page.waitForTimeout(5_000);
    expect(enginePid(), 'and none after that').toBe(0);
    const before = await back();
    await page.getByRole('button', { name: 'Start it again' }).click();
    await expect.poll(back, { timeout: 30_000 }).toBe(before + 1);
    await play(page);
    expect((await heard(page)).level, 'the song is heard').toBeGreaterThan(-40);
  });

  test('while the arrangement is exported: the dialog says it, leaves no half file, and the next export is whole', async ({ page }, info) => {
    await arrangeSong(page, name => info.outputPath(name));
    const folder = info.outputPath('songs');
    mkdirSync(folder, { recursive: true });
    await listen(page);
    await page.getByTestId('arrangement-export').click();
    const files = () => readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
    await page.getByTestId('export-destination').fill(folder);
    hold(enginePid());
    await page.getByTestId('export-start').click();
    await expect(page.getByTestId('export-running')).toBeVisible();
    await page.waitForTimeout(600);
    await endEngine(page);
    await expect(page.getByTestId('export-failed')).toContainText('The audio engine stopped before this was done. Please try again.', { timeout: 10_000 });
    expect(files(), 'no half file').toEqual([]);
    await page.getByTestId('arrangement-export-overlay').getByRole('button', { name: 'Close' }).click();
    await page.getByTestId('arrangement-export').click();
    await page.getByTestId('export-destination').fill(folder);
    await page.getByTestId('export-start').click();
    await expect(page.getByTestId('export-done')).toBeVisible({ timeout: 60_000 });
    const mix = files().find(name => /\.wav$/.test(name))!;
    const { left, rate } = readWav(mix);
    expect(left.length / rate, 'four bars, a second each').toBeGreaterThanOrEqual(4);
    expect(left.subarray(rate * 0.5, rate).reduce((most, v) => Math.max(most, Math.abs(v)), 0), 'and heard').toBeGreaterThan(0.01);
  });

  test('while the Recorder records', async ({ page, electronApp }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await allow(electronApp);
    await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
    await recordTheEngine(page);
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'recorder');
    await listen(page);
    const recorder = page.getByTestId('recorder-panel');
    await play(page);
    const plain = (await heard(page)).level;
    await recorder.getByTestId('recorder-record-button').click();
    await page.waitForTimeout(5000);
    console.log('MEASURED before', await recorder.getByTestId('recorder-status').textContent());
    const took = await endEngine(page);
    await page.waitForTimeout(3000);
    console.log('MEASURED', JSON.stringify({ took, plain, said: await said(page) }));
    expect((await said(page)).filter(words => words.includes('Recording stopped') && words.includes('"Recorded takes"'))).toHaveLength(1);
    await expect(recorder.getByTestId('recorder-status')).toHaveText('Ready to record');
    expect(await recorder.getByTestId('recorder-error').allTextContents()).toEqual([]);
    const owned = await panel(page, RECORDER, sceneId, 'getPluginTracks') as { id: string; name: string }[];
    expect(owned.length, 'the finished passes are on tracks').toBeGreaterThan(1);
    const waiting = page.locator('[data-testid^="pending-take-"]').filter({ hasText: 'part(s) on a track', hasNotText: 'before the app last started' }); // another test may have left one
    await expect(waiting, 'and the rest is offered').toContainText(`${owned.length} of ${owned.length + 1} part(s) on a track, 1 waiting`);
    await tool(page, 'dsl_track_mute', { trackId: ids[0], mute: true });
    await tool(page, 'dsl_track_mute', { trackId: owned[1]!.id, mute: false });
    await play(page);
    expect(Math.abs((await heard(page)).level - plain), 'a pass alone, as loud as what was played').toBeLessThan(6);
    await openPanel(page, 'recorder'); // a track changed by a tool is shown: its panel opened in this one's place
    await recorder.getByTestId('recorder-record-button').click();
    await expect(recorder.getByTestId('recorder-status'), 'and it records again').toContainText('Recording');
    await page.waitForTimeout(1000);
    await recorder.getByTestId('recorder-stop-button').click();
    await expect(recorder.getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 20_000 });
    const gone = new Promise(resolve => electronApp.process().once('exit', () => resolve('quit')));
    await electronApp.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
    expect(await Promise.race([gone, new Promise(resolve => setTimeout(() => resolve('still there'), 15_000))])).toBe('quit');
  });

  test('while a scene is exported', async ({ page, electronApp }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), PARTS);
    await tool(page, 'scene_set_bars', { sceneId, barLength: 32 });
    const filePath = info.outputPath('songs/Scene.wav');
    await electronApp.evaluate(({ dialog }, [path]) => {
      (process.getBuiltinModule('node:fs') as typeof import('node:fs')).mkdirSync(path!.replace(/[\\/][^\\/]*$/, ''), { recursive: true });
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path! })) as typeof dialog.showSaveDialog;
    }, [filePath]);
    await openPanel(page, 'scenes');
    await listen(page);
    const button = page.locator(`[data-testid$="-export-audio-btn-${sceneId}"]`);
    hold(enginePid()); // a render takes less than a moment: this one is asked for and never made
    await button.click();
    await page.waitForTimeout(600);
    const took = await endEngine(page);
    await expect.poll(async () => (await said(page)).filter(words => words.includes('Export failed')).map(words => words.replace(/^\d+ /, '')), { timeout: 10_000 })
      .toEqual(['Export failedThe audio engine stopped during the export. Please try again.']);
    console.log('MEASURED', JSON.stringify(took));
    expect(readdirSync(dirname(filePath)), 'no half file').toEqual([]);
    await expect(button).toBeEnabled({ timeout: 5000 });
    await button.click();
    await expect.poll(async () => (await said(page)).filter(words => words.includes('Audio exported')).length, { timeout: 60_000 }).toBeGreaterThan(0);
    const { left: wave, rate } = readWav(filePath);
    expect(wave.length / rate, 'the next one is whole').toBeCloseTo(64, 1);
  });

});

test.describe('The plug-in host ends while a knob is turned, in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(170_000);

  test('a knob turned just before the plug-in host stops twice', async ({ page }) => {
    await expect.poll(async () => ((await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[]).map(({ name }) => name), { timeout: 60_000 }).toContain('Surge XT');
    const { sceneId } = await compose(page, name => name, []);
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'lead' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
    await listen(page);
    const read = async () => (await tool(page, 'fx_list_params', { track: 'Lead', pluginIndex: 0, nonce: Math.random() })).parameters as { name: string; index: number; currentValue: number }[];
    const knob = (await read()).find(({ name }) => /cutoff/i.test(name))!;
    await tool(page, 'project_save', {});
    const turned = knob.currentValue > 0.5 ? 0.2 : 0.8;
    await tool(page, 'fx_set_param', { track: 'Lead', pluginIndex: 0, paramIndex: knob.index, value: turned });
    for (let times = 0; times < 2; times++) {
      const { pid } = await engine('plugin.getHostState');
      end(pid);
      await expect.poll(async () => { const state = await engine('plugin.getHostState'); return state.state === 'up' && state.pid !== pid; }, { timeout: 20_000, intervals: [20] }).toBe(true);
    }
    // Lost or not, the page and the tool say what is true.
    await page.waitForTimeout(1500);
    const kept = (await read()).find(({ index }) => index === knob.index)!.currentValue;
    const told = (await said(page)).filter(words => words.includes('Plugin changes lost'));
    const lost = (await tool(page, 'plugin_host_status', { nonce: 1 })).lostChanges as unknown[] ?? [];
    console.log('MEASURED', JSON.stringify({ turned, kept, told }));
    expect(Math.abs(kept - knob.currentValue), 'this one is lost').toBeLessThan(0.01);
    expect(lost).toMatchObject([{ plugin: 'Surge XT', track: 'Lead' }]);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('the last unsaved changes in Surge XT on "Lead" could not be brought back');
  });
});
