import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { endTake, refuseTakes, standIn, standInInput } from './stand-in-input';
import { compose, heard, PARTS, play, reopen, tool, type Studio } from './tones';

/** The Recorder panel on Desktop: takes, their list and Undo. The input and the recording store are a stand-in (stand-in-input.ts). */

const RECORDER = '@signalsandsorcery/recorder';
type Api = Studio & { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> }; undo: { redo(): Promise<{ ok: boolean }> } } };
const recorder = (page: Page) => page.getByTestId('recorder-panel');
const takes = (page: Page) => recorder(page).getByTestId('recorder-take-row').evaluateAll(rows => rows.map(row => row.querySelector('span')?.textContent));
/** Every track the Recorder owns, with or without a sound. */
const owned = (page: Page, sceneId: string) => page.evaluate(async ([plugin, scene]) =>
  ((await (window as unknown as Studio).electronAPI.pluginHost.invoke(plugin!, 'getPluginTracks', [], scene!)) as { name: string }[]).map(({ name }) => name), [RECORDER, sceneId]);
const calls = async (app: ElectronApplication, name: string) => (await standIn(app)).calls.filter(call => call === name).length;
const THREE = ['Take 1 · chunk 1', 'Take 2 · chunk 2', 'Take 3 · chunk 3'];

/** Studio shows what a tool made or opened, in place of the panel that was open. That can come a moment later. */
const openForGood = (page: Page): Promise<void> => expect(async () => {
  await openPanel(page, 'recorder');
  await page.waitForTimeout(2_500);
  await expect(page.getByTestId('accordion-section-recorder').locator('[aria-expanded]').first()).toHaveAttribute('aria-expanded', 'true', { timeout: 100 });
}).toPass({ timeout: 30_000 });

/** A scene of one bar, two seconds long, with the Recorder open and an input to record from. */
async function studio(page: Page, app: ElectronApplication, folder: string, parts: Parameters<typeof compose>[2] = [], fileFor = (name: string) => name): Promise<{ sceneId: string }> {
  await standInInput(app, folder);
  expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
  const { sceneId } = await compose(page, fileFor, parts);
  await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
  await openForGood(page);
  return { sceneId };
}

/** Record until the loop has cut two takes, then Stop half a second into the third. */
async function threePasses(page: Page, app: ElectronApplication): Promise<void> {
  await recorder(page).getByTestId('recorder-record-button').click();
  await expect.poll(() => calls(app, 'boundary'), { timeout: 20_000 }).toBe(2);
  await page.waitForTimeout(500);
  await recorder(page).getByTestId('recorder-stop-button').click();
  await expect(recorder(page).getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 20_000 });
}

test.describe('The Recorder in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('three passes and one Stop are three takes, each heard, once in the list of their scene, also after a reopen', async ({ page, electronApp }, info) => {
    const { sceneId } = await studio(page, electronApp, info.outputPath('store'));
    const other = String((await tool(page, 'scene_create', { name: 'Other' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await openForGood(page);
    await threePasses(page, electronApp);
    await expect.poll(() => takes(page)).toEqual(THREE);
    expect(await recorder(page).getByTestId('recorder-error').allTextContents()).toEqual([]);
    expect(await calls(electronApp, 'stop'), 'one Stop reaches the engine').toBe(1);
    const section = page.getByTestId('accordion-section-recorder');
    await expect(section, 'nothing waits under the panel').toContainText('No recorded takes are waiting.');
    // The recording's own file is gone by now: the level shown comes from the project's.
    const peaks = recorder(page).getByTestId('recorder-take-peak');
    await expect(peaks).toHaveText(['-14dB', '-20dB', '-26dB']);

    // Each take by its own button: half as loud as the one before.
    const previews = recorder(page).getByTestId('recorder-take-preview');
    const levels: number[] = [];
    for (const take of [0, 1]) {
      await previews.nth(take).click();
      levels.push((await heard(page, 0.5)).level); // a take is two seconds long
      await expect(previews.nth(take), 'it is heard once').toHaveText('▶');
      expect((await heard(page, 0.5)).level, 'then it is silent').toBeLessThan(-90);
    }
    expect(levels[0]).toBeGreaterThan(-25);
    expect(levels[0]! - levels[1]!, `the second take is not the first: ${levels}`).toBeCloseTo(6, 0);

    // And in the scene, each on its own track.
    await play(page);
    const inScene: number[] = [];
    for (const trackId of THREE.slice(0, 2)) {
      await tool(page, 'dsl_track_mute', { trackId, mute: false });
      inScene.push((await heard(page, 3)).level);
      await tool(page, 'dsl_track_mute', { trackId, mute: true });
    }
    await play(page);
    expect(inScene[0]).toBeGreaterThan(-25);
    expect(inScene[0]! - inScene[1]!, `in the scene: ${inScene}`).toBeCloseTo(6, 0);

    await tool(page, 'scene_activate', { sceneId: other });
    await expect.poll(() => takes(page), 'another scene has its own takes').toEqual([]);
    await tool(page, 'scene_activate', { sceneId });
    await expect.poll(() => takes(page)).toEqual(THREE);
    await reopen(page, sceneId);
    await openPanel(page, 'recorder');
    await expect.poll(() => takes(page), { message: 'after a reopen' }).toEqual(THREE);
    await expect(peaks).toHaveText(['-14dB', '-20dB', '-26dB']);
    await expect(section).toContainText('No recorded takes are waiting.');
  });

  test('the input stays open after a take while the panel is seen, and during a take in a hidden window; then it is closed, once', async ({ page, electronApp }, info) => {
    await studio(page, electronApp, info.outputPath('store'));
    const closed = async () => (await standIn(electronApp)).closed;
    const record = async () => {
      const before = await calls(electronApp, 'start');
      await recorder(page).getByTestId('recorder-record-button').click();
      await expect.poll(() => calls(electronApp, 'start')).toBe(before + 1);
    };
    await record();
    await page.waitForTimeout(500);
    await recorder(page).getByTestId('recorder-stop-button').click();
    await expect(recorder(page).getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 20_000 });
    await page.waitForTimeout(4_000);
    expect(await closed(), 'the panel is seen').toBe(0);
    await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, false), RECORDER);
    await expect(recorder(page)).toHaveCount(0);
    await expect.poll(closed, { timeout: 5_000 }).toBe(1);

    await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER);
    await openPanel(page, 'recorder');
    await record();
    const windows = async (shown: boolean) => {
      await electronApp.evaluate(({ BrowserWindow }, on) => { for (const w of BrowserWindow.getAllWindows()) if (on) w.showInactive(); else w.hide(); }, shown);
      // The test driver keeps the page visible in a hidden window; without it the page is told (tried in Electron 45).
      await page.waitForTimeout(500);
      await page.evaluate((hidden) => {
        if (document.hidden === hidden) return;
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      }, !shown);
    };
    await windows(false);
    await expect.poll(() => page.evaluate(() => document.hidden)).toBe(true);
    await page.waitForTimeout(4_000);
    expect(await closed(), 'the take runs').toBe(1);
    await tool(page, 'recording_stop', {});
    await expect.poll(closed, { timeout: 6_000 }).toBe(2);
    await windows(true);
  });

  test('the second song of a session is recorded like the first', async ({ page, electronApp }, info) => {
    const { sceneId } = await studio(page, electronApp, info.outputPath('store'));
    await reopen(page, sceneId); // in the same window: the panel stays as it was
    await openPanel(page, 'recorder');
    await threePasses(page, electronApp);
    await expect.poll(() => takes(page)).toEqual(THREE);
    // And one that the engine ends by itself turns the button off.
    await recorder(page).getByTestId('recorder-record-button').click();
    await expect(recorder(page).getByTestId('recorder-stop-button')).toBeEnabled();
    await expect.poll(() => calls(electronApp, 'boundary'), { timeout: 20_000 }).toBe(3);
    await endTake(electronApp, 'deviceLost');
    await expect(recorder(page).getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 20_000 });
  });

  test('one Undo takes a recording with all its takes out of the panel and the project, Redo brings it back, and an agent\'s delete is followed', async ({ page, electronApp }, info) => {
    const { sceneId } = await studio(page, electronApp, info.outputPath('store'));
    await threePasses(page, electronApp);
    await expect.poll(() => takes(page)).toEqual(THREE);
    // A take that was listened to is no step of its own.
    const listen = recorder(page).getByTestId('recorder-take-preview').first();
    await listen.click();
    expect((await heard(page, 0.1)).level).toBeGreaterThan(-25);
    await listen.click();
    expect((await heard(page, 0.1)).level, '■ ends it').toBeLessThan(-90);
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo())).ok).toBe(true);
    await expect.poll(() => takes(page), { message: 'one Undo' }).toEqual([]);
    expect(await owned(page, sceneId), 'no empty track is left').toEqual([]);
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.redo())).ok).toBe(true);
    await expect.poll(() => takes(page), { message: 'Redo' }).toEqual(THREE);
    expect(await owned(page, sceneId)).toEqual(THREE);
    await tool(page, 'dsl_track_delete', { trackId: THREE[0] });
    await expect.poll(() => takes(page), { message: 'deleted by an agent' }).toEqual(THREE.slice(1));
    expect(await owned(page, sceneId)).toEqual(THREE.slice(1));
  });

  test('a recording that ends because its scene or the panel is left is added to its own scene, once, when the panel is open there', async ({ page, electronApp }, info) => {
    const { sceneId } = await studio(page, electronApp, info.outputPath('store'), [PARTS[0]], name => info.outputPath(name));
    const other = String((await tool(page, 'scene_create', { name: 'Other' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await openForGood(page);
    const cut = async (times: number) => {
      const before = await calls(electronApp, 'boundary');
      await recorder(page).getByTestId('recorder-record-button').click();
      await expect.poll(() => calls(electronApp, 'boundary'), { timeout: 20_000 }).toBe(before + times);
    };
    await cut(1);
    await tool(page, 'scene_activate', { sceneId: other });
    await expect.poll(() => calls(electronApp, 'stop'), 'the recording ends').toBe(1);
    await expect(page.getByText('Your recording is kept')).toBeVisible();
    expect([await owned(page, sceneId), await owned(page, other)]).toEqual([[], []]);
    await tool(page, 'scene_activate', { sceneId });
    await expect.poll(() => takes(page), { timeout: 15_000 }).toEqual(THREE.slice(0, 2));
    await expect(page.getByText('Your recording was added')).toBeVisible();

    await openForGood(page);
    await cut(1);
    const on = (enabled: boolean) => page.evaluate(([id, value]) => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id as string, value as boolean), [RECORDER, enabled] as const);
    expect((await on(false)).success).toBe(true);
    await expect(recorder(page)).toHaveCount(0);
    await expect.poll(() => calls(electronApp, 'stop'), 'the recording ends with its panel').toBe(2);
    expect((await on(true)).success).toBe(true);
    await openForGood(page);
    await expect.poll(() => takes(page), { timeout: 15_000 }).toEqual([...THREE.slice(0, 2), 'Take 3 · chunk 1', 'Take 4 · chunk 2']);
    expect(await owned(page, other)).toEqual([]);
    await expect(page.getByTestId('accordion-section-recorder'), 'none waits, and none is there twice').toContainText('No recorded takes are waiting.');

    // Listening stops the scene; at the next Play the scene is heard as it was, without the take.
    await tool(page, 'deck_stop', { deckId: 'loop-a' });
    await play(page);
    const scene = (await heard(page)).level;
    expect(scene, 'the scene is heard').toBeGreaterThan(-40);
    await recorder(page).getByTestId('recorder-take-preview').first().click();
    expect((await heard(page, 0.5)).level - scene, 'the take alone, louder than the scene').toBeGreaterThan(3);
    await play(page);
    expect((await heard(page)).level, 'the scene again').toBeCloseTo(scene, 0);
  });

  test('a recording that the engine ends by itself turns the button off and keeps its takes, once', async ({ page, electronApp }, info) => {
    const { sceneId } = await studio(page, electronApp, info.outputPath('store'));
    const record = async (times: number) => {
      const before = await calls(electronApp, 'boundary');
      await recorder(page).getByTestId('recorder-record-button').click();
      await expect.poll(() => calls(electronApp, 'boundary'), { timeout: 20_000 }).toBe(before + times);
    };
    const off = () => expect(recorder(page).getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 20_000 });
    const words = page.getByText('The input was disconnected.', { exact: false });
    await record(1);
    await endTake(electronApp, 'deviceLost');
    await off();
    await expect(words).toHaveCount(1);
    await expect(words).toContainText('What you played until then is kept.');
    await expect.poll(() => takes(page)).toEqual(THREE.slice(0, 2));
    await page.waitForTimeout(2000);
    expect([await takes(page), await owned(page, sceneId)], 'once').toEqual([THREE.slice(0, 2), THREE.slice(0, 2)]);
    expect(await recorder(page).getByTestId('recorder-error').allTextContents()).toEqual([]);
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo())).ok).toBe(true);
    await expect.poll(() => takes(page), { message: 'one Undo' }).toEqual([]);

    // The next recording begins at once, and ends before its first sound: nothing is left of it.
    await recorder(page).getByTestId('recorder-record-button').click();
    await expect.poll(() => calls(electronApp, 'start')).toBe(2);
    await endTake(electronApp, 'deviceLost', true);
    await off();
    await expect(words.filter({ hasText: 'Nothing was recorded.' })).toHaveCount(1);
    await page.waitForTimeout(2000);
    expect([await takes(page), await owned(page, sceneId)], 'no track is left behind').toEqual([[], []]);

    await record(1);
    await recorder(page).getByTestId('recorder-stop-button').click();
    await off();
    await expect.poll(() => takes(page)).toEqual(THREE.slice(0, 2));
  });

  test('a disk that fills up during a recording ends it, says so, and keeps what was played', async ({ page, electronApp }, info) => {
    const { sceneId } = await studio(page, electronApp, info.outputPath('store'));
    await recorder(page).getByTestId('recorder-record-button').click();
    await expect.poll(() => calls(electronApp, 'boundary'), { timeout: 20_000 }).toBe(1);
    await endTake(electronApp, 'noSpace');
    await expect(page.getByText('The disk is full. Free some space, then record again. What you played until then is kept.')).toHaveCount(1);
    await expect(recorder(page).getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 20_000 });
    await expect.poll(() => takes(page)).toEqual(THREE.slice(0, 2));
    await reopen(page, sceneId);
    await openPanel(page, 'recorder');
    await expect.poll(() => takes(page), { message: 'after a reopen' }).toEqual(THREE.slice(0, 2));
  });

  test('a recording that the engine ends just as its scene or the panel is left is placed there once', async ({ page, electronApp }, info) => {
    const { sceneId } = await studio(page, electronApp, info.outputPath('store'));
    const other = String((await tool(page, 'scene_create', { name: 'Other' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    const enable = (on: boolean) => page.evaluate(([id, value]) => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id as string, value as boolean), [RECORDER, on] as const);
    const leave = () => tool(page, 'scene_activate', { sceneId: other }), close = () => enable(false), end = () => endTake(electronApp, 'deviceLost');
    // Of two things at once either may come first: a take that is over already cannot be ended by the engine.
    const endAtOnce = () => end().catch((error: unknown) => { if (!String(error).includes('no take is recording')) throw error; });
    let kept = 0;
    for (const [what, go] of [
      ['ended, then the scene left', async () => { await end(); await leave(); }], ['both at once', async () => { await Promise.all([leave(), endAtOnce()]); }],
      ['ended, then the panel closed', async () => { await end(); await close(); }], ['the panel closed at once', async () => { await Promise.all([endAtOnce(), close()]); }],
    ] as const) {
      const before = await calls(electronApp, 'boundary');
      await recorder(page).getByTestId('recorder-record-button').click();
      await expect.poll(() => calls(electronApp, 'boundary'), { timeout: 20_000 }).toBe(before + 1);
      await go();
      kept += 2;
      await page.waitForTimeout(1500);
      await enable(true);
      await tool(page, 'scene_activate', { sceneId });
      await openPanel(page, 'recorder');
      await expect.poll(async () => (await takes(page)).length, { timeout: 15_000, message: what }).toBe(kept);
      await page.waitForTimeout(1500);
      expect([(await owned(page, sceneId)).length, await owned(page, other)], `${what}: once`).toEqual([kept, []]);
      await expect(recorder(page).getByTestId('recorder-status')).toHaveText('Ready to record');
    }
    await expect(page.getByTestId('accordion-section-recorder')).toContainText('No recorded takes are waiting.');
  });

  test('turned off in Settings during a recording, the Recorder ends it, and Studio quits', async ({ page, electronApp }, info) => {
    await studio(page, electronApp, info.outputPath('store'));
    await recorder(page).getByTestId('recorder-record-button').click();
    await expect.poll(() => calls(electronApp, 'start')).toBe(1);
    expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, false), RECORDER)).success).toBe(true);
    expect(await calls(electronApp, 'stop')).toBe(1);
    const gone = new Promise<boolean>(resolve => electronApp.process().once('exit', () => resolve(true)));
    void electronApp.close().catch(() => undefined);
    const quit = await Promise.race([gone, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 20_000))]);
    if (!quit) electronApp.process().kill('SIGKILL');
    expect(quit, 'Studio quits').toBe(true);
  });

  test('a take the store will not give out waits under the panel, and leaves no empty track and no empty Undo step', async ({ page, electronApp }, info) => {
    const { sceneId } = await studio(page, electronApp, info.outputPath('store'));
    const sceneName = async () => (await tool(page, 'sas_inspect_scene', { sceneId }) as { scene: { name: string } }).scene.name;
    const before = await sceneName();
    await tool(page, 'scene_rename', { sceneId, newName: 'My last edit' });
    await refuseTakes(electronApp, true);
    await threePasses(page, electronApp);
    await expect(recorder(page).getByTestId('recorder-error')).toContainText('The take could not be added to the track. It is kept under "Recorded takes".');
    expect(await takes(page)).toEqual([]);
    expect(await owned(page, sceneId), 'no empty track').toEqual([]);
    await expect(page.getByTestId('accordion-section-recorder')).toContainText('0 of 3 part(s) on a track, 3 waiting');
    expect(await sceneName()).toBe('My last edit');
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.redo())).ok, 'and nothing for Redo: it would bring back an empty track').toBe(false);
    expect(await owned(page, sceneId)).toEqual([]);
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo())).ok).toBe(true);
    expect(await sceneName(), 'Undo takes back the last thing the musician did, not a recording that left nothing').toBe(before);
  });
});
