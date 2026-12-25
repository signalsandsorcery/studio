import { chmodSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady, project, openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { allow, compose, heard, panel, PARTS, play, reopen, tool, type Studio } from './tones';

/** A take by tools alone on Desktop, from the input to the scene. The input is the engine's own silent output, simulated: a tone that plays is what it hears. */

const RECORDER = '@signalsandsorcery/recorder';
type Api = Studio & { electronAPI: {
  pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> };
  audioDevice: { getRecordingLatencyOffset(): Promise<unknown>; setRecordingLatencyOffset(frames: number): Promise<unknown> };
} };
type Meter = { active: boolean; peakDb: number };

test.describe('Recording by tools in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  // The delay belongs to the profile, which the next spec of the run shares.
  test.afterEach(({ page }) => page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.setRecordingLatencyOffset(0)).catch(() => undefined)); // (a restarted app has another page)
  test.beforeAll(() => { process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { delete process.env.SAS_ENGINE_SIMULATED_INPUT; });

  test('the input is chosen and metered, a take is recorded, placed, heard and kept, and its recording is deleted', async ({ page, electronApp }, info) => {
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
    const audio = join(await electronApp.evaluate(() => String(process.env.HOME)), 'Library/Application Support/signals-and-sorcery/recordings/audio');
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

  test('a take that the project takes no file for says where it is; when the folder can be written again, Try again puts it on its track', async ({ page, electronApp }, info) => {
    test.skip(process.platform === 'win32' || process.getuid?.() === 0, 'Here a folder can not be closed to its owner');
    await allow(electronApp);
    expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
    const { sceneId, ids: [synth] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'audio_set_input_device', { deviceId: 'simulated-input' });
    await play(page);
    const plain = (await heard(page)).level;
    await tool(page, 'recording_start', {});
    await page.waitForTimeout(3000);
    const { sessionId } = await tool(page, 'recording_stop', {}) as { sessionId: string };
    const { id: take } = await panel(page, RECORDER, sceneId, 'createTrack', { name: 'Take' }) as { id: string };
    await tool(page, 'project_save', {});
    await openPanel(page, 'recorder');
    const list = page.getByTestId('pending-takes'), refusal = page.getByTestId('pending-takes-refusal');
    await expect(list).toContainText('Recorded takes');
    await page.getByTestId('pending-takes-refresh').click();

    const sounds = `${path}/audio`;
    mkdirSync(sounds, { recursive: true });
    chmodSync(sounds, 0o555);
    try {
      const add = page.getByTestId(`pending-take-add-${sessionId}-1`);
      await expect(add, 'the words send the musician to this button').toHaveText('Add to track');
      await add.click();
      await page.getByTestId('pending-take-track-select').selectOption(take);
      await page.getByTestId('pending-take-add-confirm').click();
      await expect(refusal).toContainText('The take could not be written into the project. It is kept under "Recorded takes".', { timeout: 20_000 });
      expect(await refusal.textContent(), 'nothing of the system').not.toMatch(/os error|denied|IMPORT_FAILED/i);
      await expect(add, 'it still waits').toBeVisible();
    } finally {
      chmodSync(sounds, 0o755);
    }
    await page.getByTestId('pending-takes-add-again').click();
    await expect(refusal).toHaveCount(0);
    await expect.poll(async () => ((await tool(page, 'recording_tracks', { nonce: Math.random() })).tracks as { trackId: string; recordedClips: number }[]).find(({ trackId }) => trackId === take)?.recordedClips, 'it is on its track').toBe(1);
    await tool(page, 'dsl_track_mute', { trackId: synth, mute: true });
    expect(Math.abs((await heard(page)).level - plain), 'and is heard as it was played').toBeLessThan(2);
  });

  test('a recording that waits is still there, whole, after its store was tidied by a tool and Studio was started again', async ({ page, electronApp }, info) => {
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
    const notes = join(await electronApp.evaluate(() => String(process.env.HOME)), 'Library/Application Support/signals-and-sorcery/recordings/meta');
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
