import { chmodSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady, project, openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { appFolder, needsRecording } from './this-computer';
import { allow, compose, heard, panel, PARTS, play, reopen, tool, type Studio } from './tones';

/** A take by tools alone on Desktop, from the input to the scene. The input is the engine's own silent output, simulated: a tone that plays is what it hears. */

const RECORDER = '@signalsandsorcery/recorder';
type Api = Studio & { electronAPI: {
  pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> };
  audioDevice: { getRecordingLatencyOffset(): Promise<unknown>; setRecordingLatencyOffset(frames: number): Promise<unknown> };
} };
type Meter = { active: boolean; peakDb: number };

/** A song with a tone, and a take of it that the project's folder for sounds, closed, does not take. The take was added by hand, in the panel. */
async function refusedTake(page: Page, app: ElectronApplication, info: TestInfo) {
  test.skip(process.platform === 'win32' || process.getuid?.() === 0, 'Here a folder can not be closed to its owner');
  await allow(app);
  expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
  const { sceneId, ids: [synth] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
  const { path, id: song } = await project(page) as unknown as { path: string; id: string };
  await tool(page, 'audio_set_input_device', { deviceId: 'simulated-input' });
  await play(page);
  const plain = (await heard(page)).level;
  await tool(page, 'recording_start', {});
  await page.waitForTimeout(3000);
  const { sessionId } = await tool(page, 'recording_stop', {}) as { sessionId: string };
  const { id: take } = await panel(page, RECORDER, sceneId, 'createTrack', { name: 'Take' }) as { id: string };
  await tool(page, 'project_save', {});
  await openPanel(page, 'recorder');
  const add = page.getByTestId(`pending-take-add-${sessionId}-1`), refusal = page.getByTestId('pending-takes-refusal');
  await page.getByTestId('pending-takes-refresh').click();
  /** By hand: the take, its track in the scene, Add. */
  const addTo = async (): Promise<void> => {
    await expect(add, 'it waits under "Recorded takes"').toHaveText('Add to track');
    // The list is read again when the project changes, and a choice that was open then is made again.
    await expect(async () => {
      await add.click({ timeout: 2_000 });
      await page.getByTestId('pending-take-track-select').selectOption({ label: 'Mix · Take' }, { timeout: 2_000 });
      await page.getByTestId('pending-take-add-confirm').click({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
  };
  const sounds = `${path}/audio`;
  mkdirSync(sounds, { recursive: true });
  const open = (): void => chmodSync(sounds, 0o755);
  chmodSync(sounds, 0o555);
  try {
    await addTo();
    await expect(refusal).toContainText('It is kept under "Recorded takes".', { timeout: 20_000 });
    expect(await refusal.textContent(), 'nothing of the system').not.toMatch(/os error|denied|IMPORT_FAILED|READ_ONLY/i);
  } catch (error) { open(); throw error; }
  // An engine that refuses only the sound goes on with the song; one that does not says so of every change.
  const { result } = await page.evaluate(([session, trackId]) => (window as unknown as Api).electronAPI.tools.execute('recording_attach', { sessionId: session, chunkIndex: 1, trackId }), [sessionId, take] as const);
  /** The take is on its one track, and sounds as it was played. */
  const sings = async (): Promise<void> => {
    await expect.poll(async () => ((await tool(page, 'recording_tracks', { nonce: Math.random() })).tracks as { name: string; recordedClips: number }[]).filter(({ name }) => name === 'Take').map(({ recordedClips }) => recordedClips), 'it is on its track').toEqual([1]);
    await tool(page, 'dsl_track_mute', { trackId: synth, mute: true });
    // The take is shorter than the loop: a whole turn is listened to.
    const loudest = async (): Promise<number> => Math.max(...(await heard(page, 8)).quarters);
    if (await loudest() < -60) await play(page);
    expect(Math.abs(await loudest() - plain), 'and is heard as it was played').toBeLessThan(2);
  };
  return { path, song, open, addTo, refusal, sings, noMoreChanges: /^read_only/i.test(result?.error ?? '') };
}

test.describe('Recording by tools in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  // The delay belongs to the profile, which the next spec of the run shares.
  test.afterEach(({ page }) => page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.setRecordingLatencyOffset(0)).catch(() => undefined)); // (a restarted app has another page)
  test.beforeAll(() => { process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { delete process.env.SAS_ENGINE_SIMULATED_INPUT; });

  test('the input is chosen and metered, a take is recorded, placed, heard and kept, and its recording is deleted', async ({ page, electronApp }, info) => {
    needsRecording();
    await allow(electronApp);
    expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
    const { sceneId, ids: [synth] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'audio_set_input_device', { deviceId: 'simulated-input' });
    await tool(page, 'input_set_latency', { samples: 480 });
    expect(JSON.stringify(await page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.getRecordingLatencyOffset()))).toContain('480');
    await tool(page, 'input_set_latency', { samples: 0 });

    const meter = async () => await tool(page, 'recording_get_input_level', { nonce: Math.random() }) as unknown as Meter;
    await play(page);
    const plain = (await heard(page)).level;
    expect((await meter()).active, 'no meter yet').toBe(false);
    await tool(page, 'input_monitoring_start', { deviceId: 'simulated-input' });
    await expect.poll(async () => { const { active, peakDb } = await meter(); return active && peakDb > -40; }, 'the input hears the tone').toBe(true);
    await tool(page, 'input_monitoring_stop', {});
    await expect.poll(async () => (await meter()).active).toBe(false);

    const sessions = async () => (await tool(page, 'recording_sessions', { nonce: Math.random() })).sessions as { sid?: string; sessionId?: string }[];
    // Another spec of the run may have left a recording of another song.
    const others = (await sessions()).map(({ sid, sessionId }) => sid ?? sessionId);
    await tool(page, 'recording_start', {});
    await page.waitForTimeout(3000);
    // The stop answers when the take is written: what comes next needs no wait.
    const stopped = await tool(page, 'recording_stop', {}) as { sessionId: string; chunks: number; durationMs: number; finished: boolean };
    const list = await sessions(), { sessionId } = stopped;
    expect(list.map(({ sid, sessionId: id }) => sid ?? id).filter(id => !others.includes(id))).toEqual([sessionId]);
    const { chunks, state } = await tool(page, 'recording_sessions', { sessionId }) as { chunks: { chunkIndex: number }[]; state: string };
    expect({ state, chunks: chunks.length }, JSON.stringify(stopped)).toEqual({ state: 'stopped', chunks: stopped.chunks });
    expect(stopped.finished && stopped.chunks > 0, JSON.stringify(stopped)).toBe(true);
    expect(stopped.durationMs, 'the length of the take').toBeGreaterThan(2800);
    const { id: take } = await panel(page, RECORDER, sceneId, 'createTrack', { name: 'Take' }) as { id: string };
    await tool(page, 'recording_attach', { sessionId, chunkIndex: 1, trackId: take });
    await tool(page, 'dsl_track_mute', { trackId: synth, mute: true });
    const alone = (await heard(page)).level;
    expect(Math.abs(alone - plain), 'the take alone, as loud as what it recorded').toBeLessThan(2);

    // A second one, not kept: it waits, is put down, and its sound leaves the disk.
    const audio = join(appFolder(), 'recordings/audio');
    const sounds = (sid: string) => existsSync(join(audio, sid)) ? readdirSync(join(audio, sid)).filter(name => name.endsWith('.wav')) : [];
    await tool(page, 'recording_start', { again: 1 });
    await page.waitForTimeout(3000);
    await tool(page, 'recording_stop', { again: 1 });
    await expect.poll(async () => JSON.stringify(await sessions()), 'the second one is finished').not.toContain('"stopping"');
    const second = String((await sessions()).map(({ sid, sessionId: id }) => sid ?? id).find(id => id !== sessionId && !others.includes(id)));
    expect(sounds(second), 'it is on the disk').not.toEqual([]);
    const waiting = await tool(page, 'recording_sessions', { sessionId: second }) as { chunks: { chunkIndex: number }[] };
    await tool(page, 'recording_session_retire', { sessionId: second, discard: waiting.chunks.map(({ chunkIndex }) => chunkIndex) });
    expect(JSON.stringify(await sessions()), 'it waits no more').not.toContain(second);
    await tool(page, 'recording_audio_delete', { sessionId: second });
    await expect.poll(() => sounds(second), 'its sound is gone').toEqual([]);
    await play(page); // Stop
    await reopen(page, sceneId);
    await play(page);
    expect(Math.abs((await heard(page)).level - alone), 'the song keeps the take').toBeLessThan(1);
  });

  test('without an input the panel leads to where one is chosen; a take that waits is put down by hand, after a question', async ({ page, electronApp }, info) => {
    needsRecording();
    await allow(electronApp);
    expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await openPanel(page, 'recorder');
    const toSettings = page.getByTestId('recorder-open-audio-settings');
    if (await toSettings.isVisible()) {
      await toSettings.click();
      await expect(page.getByTestId('audio-routing-input-select')).toBeVisible();
      await page.getByTestId('audio-routing-input-select').selectOption('simulated-input');
      await page.getByTestId('settings-done').click();
    }
    await openPanel(page, 'recorder');
    await expect(page.getByTestId('recorder-record-button')).toBeEnabled();
    await play(page);
    await tool(page, 'recording_start', {});
    await page.waitForTimeout(2000);
    const { sessionId } = await tool(page, 'recording_stop', {}) as { sessionId: string };
    await page.getByTestId('pending-takes-refresh').click();
    const take = page.getByTestId(`pending-take-${sessionId}`);
    await expect(take).toBeVisible();
    await page.getByTestId(`pending-take-discard-${sessionId}`).click();
    const question = page.getByRole('dialog').filter({ hasText: 'Discard this take?' });
    await question.getByRole('button', { name: /^(Cancel|Keep)/ }).click();
    await expect(take, 'asked and kept').toBeVisible();
    await page.getByTestId(`pending-take-discard-${sessionId}`).click();
    await question.getByRole('button', { name: /^Discard/ }).click();
    await expect(take).toHaveCount(0);
    expect(JSON.stringify((await tool(page, 'recording_sessions', { nonce: Math.random() })).sessions), 'nothing waits for it').not.toContain(sessionId);
  });

  test('a take that a closed folder does not take, and the project takes no more changes: Save As… keeps the song, and the take is added to the copy', async ({ page, electronApp }, info) => {
    const { path, open, addTo, refusal, sings, noMoreChanges } = await refusedTake(page, electronApp, info);
    try {
      test.skip(!noMoreChanges, 'This engine refuses only the sound: the test after the next one is for it');
      await expect(refusal).toContainText('this project takes no more changes');
      await expect(page.getByTestId('pending-takes-add-again'), 'the same once more would not help').toHaveCount(0);
      const copy = info.outputPath('Copy.sasproject');
      await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }); }, copy);
      await page.getByTestId('pending-takes-save-as').click();
      await expect.poll(async () => (await project(page) as unknown as { path: string }).path, { timeout: 30_000 }).toBe(copy);
      expect(copy).not.toBe(path);
      await openPanel(page, 'recorder');
      await addTo();
      await expect(refusal).toContainText('This take was recorded in another project.');
      await page.getByTestId('pending-takes-add-again').click();
      await expect(refusal).toHaveCount(0);
      await sings();
    } finally { open(); }
  });

  test('a take that a closed folder does not take is still there when the project was opened again, and is added then', async ({ page, electronApp }, info) => {
    const { path, open, addTo, refusal, sings, noMoreChanges } = await refusedTake(page, electronApp, info);
    open();
    test.skip(!noMoreChanges, 'This engine refuses only the sound: the next test is for it');
    await tool(page, 'project_close', { nonce: Math.random() });
    await tool(page, 'project_open', { path, nonce: Math.random() });
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'recorder');
    await addTo();
    await expect(refusal).toHaveCount(0);
    await sings();
  });

  test('a take that a closed folder does not take, in a song that goes on: when the folder is open again, Try again puts it on its track', async ({ page, electronApp }, info) => {
    const { open, refusal, sings, noMoreChanges } = await refusedTake(page, electronApp, info);
    open();
    test.skip(noMoreChanges, 'This engine takes no more changes after it: the two tests before are for it');
    await expect(refusal).toContainText('The take could not be written into the project.');
    await page.getByTestId('pending-takes-add-again').click();
    await expect(refusal).toHaveCount(0);
    await sings();
  });

  test('a recording that waits is still there, whole, after its store was tidied by a tool and Studio was started again', async ({ page, electronApp }, info) => {
    needsRecording();
    await allow(electronApp);
    expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
    const { sceneId, ids: [synth] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'audio_set_input_device', { deviceId: 'simulated-input' });
    await play(page);
    const plain = (await heard(page)).level;
    const waiting = async (at: Page) => JSON.stringify((await tool(at, 'recording_sessions', { nonce: Math.random() })).sessions);
    const sids = (list: string) => [...list.matchAll(/"sid":"([0-9a-f]{32})"/g)].map(([, sid]) => sid!);
    const others = sids(await waiting(page));
    await tool(page, 'recording_start', {});
    await page.waitForTimeout(3000);
    await tool(page, 'recording_stop', {});
    await tool(page, 'project_save', {});
    await expect.poll(() => waiting(page), 'the take is finished').not.toContain('"stopping"');
    const before = await waiting(page);
    const sessionId = String(sids(before).find(sid => !others.includes(sid)));
    // The store keeps its notes under the app's folder of this run's own home.
    const notes = join(appFolder(), 'recordings/meta');
    const files = () => readdirSync(notes, { recursive: true }).map(String).sort().map(name => `${name} ${statSync(join(notes, name)).size}`);
    const written = files();
    await tool(page, 'recording_store_resolve', { kind: 'compact' });
    expect(files(), 'the notes are written anew').not.toEqual(written);
    expect(await waiting(page), 'the recording is as it was').toBe(before);

    const { newApp, newPage } = await restartApp(electronApp);
    try {
      await apiReady(newPage);
      await tool(newPage, 'project_open', { path });
      await tool(newPage, 'scene_activate', { sceneId });
      expect(await waiting(newPage), 'also after a restart').toBe(before);
      await openPanel(newPage, 'recorder');
      await expect(newPage.getByTestId('recorder-panel').getByTestId('recorder-record-button'), 'the chosen input is there again').toBeVisible();
      expect((await tool(newPage, 'recording_get_input_level', { nonce: Math.random() })).active, 'and nobody has opened the microphone').toBe(false);
      const { id: take } = await panel(newPage, RECORDER, sceneId, 'createTrack', { name: 'Take' }) as { id: string };
      await tool(newPage, 'recording_attach', { sessionId, chunkIndex: 1, trackId: take });
      await tool(newPage, 'dsl_track_mute', { trackId: synth, mute: true });
      await play(newPage);
      expect(Math.abs((await heard(newPage)).level - plain), 'and it sounds as it was played').toBeLessThan(2);
    } finally {
      await newApp.close();
    }
  });
});
