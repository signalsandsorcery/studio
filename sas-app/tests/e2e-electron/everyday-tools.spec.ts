import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project, SYNTH } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { isolated } from './isolated-profile';
import { appFolder, needsRecording } from './this-computer';
import { allow, compose, heard, panel, PARTS, pitchOf, play, reopen, settled, tone, tool, type Studio } from './tones';

/** Tools a musician asks for now and then, on Desktop: judged by the sound, the files or the project, never by their own answer. */

const RECORDER = '@signalsandsorcery/recorder';
const CHAT = '@signalsandsorcery/chat-panel';
type Api = Studio & { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> } } };
const enable = async (page: Page, id: string) =>
  expect((await page.evaluate(plugin => (window as unknown as Api).electronAPI.pluginManager.setEnabled(plugin, true), id)).success).toBe(true);
const level = async (page: Page, seconds?: number) => (await heard(page, seconds)).level;

/** The exported song's pitch in its first section. */
async function firstPitch(page: Page, folder: string, name: string): Promise<number> {
  const { jobId } = await tool(page, 'arrangement_export', { outputs: ['mix'], path: folder, name, tail: '0' });
  let job: { status?: string; error?: string; result?: { changes?: { files?: { kind: string; path: string }[] } } } = {};
  await expect.poll(async () => { job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
  return pitchOf(job.result!.changes!.files!.find(({ kind }) => kind === 'mix')!.path);
}

test.describe('Everyday tools in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  test.beforeAll(() => { process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { delete process.env.SAS_ENGINE_SIMULATED_INPUT; });

  test('an audio track says where its sound lies, is deleted by a tool, and Undo brings it back', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), []);
    await enable(page, RECORDER);
    const file = info.outputPath('take.wav');
    writeFileSync(file, tone(480, 0.1));
    const { id } = await panel(page, RECORDER, sceneId, 'createTrack', { name: 'Take' }) as { id: string };
    await panel(page, RECORDER, sceneId, 'writeAudioClip', id, file);
    const cues = async () => await tool(page, 'track_audio_cues', { track: 'Take', nonce: Math.random() }) as { offsetSamples: number; audioFilePath: string | null };
    expect((await cues()).offsetSamples).toBe(0);
    await panel(page, RECORDER, sceneId, 'setAudioOffsetSamples', id, 24_000);
    const moved = await cues();
    expect(moved.offsetSamples, 'where the panel has put it').toBe(24_000);
    expect(moved.audioFilePath && existsSync(moved.audioFilePath), 'and its file is there').toBe(true);

    await play(page);
    const plain = await level(page);
    expect(plain, 'it is heard').toBeGreaterThan(-40);
    await tool(page, 'audio_track_delete', { trackId: id });
    expect(await level(page), 'gone').toBeLessThan(-90);
    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo())).ok).toBe(true);
    expect(Math.abs(await level(page) - plain), 'Undo').toBeLessThan(1);
    await tool(page, 'audio_track_delete', { trackId: id, nonce: 2 });
    await play(page);
    await reopen(page, sceneId);
    await play(page);
    expect(await level(page), 'still gone after a reopen').toBeLessThan(-90);
  });

  test('the test tone is heard at the level asked for, and stops', async ({ page }) => {
    await compose(page, name => name, []);
    await tool(page, 'audio_test_tone', { frequency: 1000, level: 0.2 });
    const loud = await level(page, 1);
    expect(loud).toBeGreaterThan(-30);
    await tool(page, 'audio_test_tone', { frequency: 1000, level: 0.1 });
    expect(loud - await level(page, 1), 'half the level').toBeCloseTo(6, 0);
    await tool(page, 'sample_preview_stop', {});
    expect(await level(page, 1)).toBeLessThan(-90);
  });

  test('the input\'s clip light stays on after an overload until a tool clears it', async ({ page }, info) => {
    needsRecording();
    await compose(page, name => info.outputPath(name), [['synth', 480, 0.9], ['bass', 480, 0.9]] as never);
    await enable(page, RECORDER);
    await tool(page, 'audio_set_input_device', { deviceId: 'simulated-input' });
    const clipped = async () => (await tool(page, 'recording_get_input_level', { nonce: Math.random() })).clipped;
    await tool(page, 'input_monitoring_start', { deviceId: 'simulated-input' });
    try {
      expect(await clipped()).toBe(false);
      await play(page);
      await expect.poll(clipped, 'twice as loud as the input takes').toBe(true);
      await play(page); // Stop
      expect(await level(page, 0.5)).toBeLessThan(-90);
      expect(await clipped(), 'it is quiet, and the light stays').toBe(true);
      await tool(page, 'recording_clear_input_clip_indicator', {});
      await expect.poll(clipped).toBe(false);
    } finally {
      await tool(page, 'input_monitoring_stop', {});
    }
  });

  test('the drum pack that came with Studio is put aside, not deleted, and comes back', async ({ page, electronApp }) => {
    await compose(page, name => name, []);
    await allow(electronApp);
    const root = join(appFolder(), 'sample-packs');
    const pack = join(root, 'drums');
    expect(existsSync(pack), 'this profile has no pack of its own').toBe(false);
    mkdirSync(pack, { recursive: true });
    writeFileSync(join(pack, 'kick.wav'), tone(60, 0.5, 1));
    const aside = () => readdirSync(root).filter(name => name.startsWith('drums-backup'));
    const before = aside();
    try {
      await tool(page, 'user_sample_disable_factory', { kind: 'drums' });
      expect(existsSync(pack), 'Studio finds it no more').toBe(false);
      const [made] = aside().filter(name => !before.includes(name));
      expect(made && readdirSync(join(root, made)), 'its sounds are kept').toEqual(['kick.wav']);
      await tool(page, 'user_sample_enable_factory', { kind: 'drums' });
      expect(readdirSync(pack), 'it is back').toEqual(['kick.wav']);
      expect(aside()).toEqual(before);
    } finally {
      for (const name of ['drums', ...aside().filter(kept => !before.includes(kept))]) rmSync(join(root, name), { recursive: true, force: true });
    }
  });

  test('the chat of a project is exported, also after a reopen, and another project has its own', async ({ page }) => {
    const { sceneId } = await compose(page, name => name, []);
    await enable(page, CHAT);
    const contents = [{ role: 'user', parts: [{ text: 'make the bass warmer' }] }, { role: 'model', parts: [{ text: 'done' }] }];
    const exported = async () => (await tool(page, 'pi_ai_export_conversation', { nonce: Math.random() })).messages;
    expect(await exported()).toEqual([]);
    await panel(page, CHAT, sceneId, 'setProjectData', 'chat.conversation.v1', { version: 1, projectId: 'p', savedAt: 5, model: 'm', contents });
    expect(await exported()).toEqual(contents);
    await reopen(page, sceneId);
    expect(await exported(), 'after a reopen').toEqual(contents);
    await compose(page, name => name, []);
    expect(await exported(), 'a new project').toEqual([]);
  });

  test('the words of a section choose the take that is heard there', async ({ page, electronApp }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await allow(electronApp);
    const first = song.tracks.A!, scene = song.scenes.A!, file = info.outputPath('second.wav');
    writeFileSync(file, tone(960, 0.1));
    const { id: second } = await panel(page, SYNTH, scene, 'createTrack', { name: 'second', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, scene, 'setTrackInstrumentSampler', second, { name: 'second', zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
    await panel(page, SYNTH, scene, 'writeMidiClip', second, { notes: Array.from({ length: 8 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.5, velocity: 100 })) });
    await tool(page, 'track_alternatives', { action: 'group', tracks: [first, second] });
    const folder = dirname(file), pitches: number[] = [];
    for (const take of [0, 1]) {
      await tool(page, 'lyrics_set_section', { index: 0, lines: [`take ${take}`], take, voiceTrackDbId: first });
      await tool(page, 'lyrics_pin_takes', { nonce: take });
      pitches.push(await firstPitch(page, folder, `Take ${take}`));
    }
    console.log('MEASURED', JSON.stringify({ pitches }));
    expect(pitches[1]! / pitches[0]!, 'the second take is an octave higher').toBeCloseTo(2, 1);
  });

  test('a file is taken down an octave by a tool, and the file it came from stays', async ({ page }, info) => {
    await compose(page, name => name, []);
    const file = info.outputPath('tone.wav');
    writeFileSync(file, tone(480, 0.1, 3));
    const { outputPath } = await tool(page, 'process_audio', { inputPath: file, operations: [{ tool: 'pitch-shift', params: { semitones: -12 } }] }) as { outputPath: string };
    expect(outputPath).not.toBe(file);
    expect(Math.abs(pitchOf(outputPath) - 240)).toBeLessThanOrEqual(3);
    expect(Math.abs(pitchOf(file) - 480)).toBeLessThanOrEqual(1);
  });

  test('a plan made and carried out by tools is one step of Undo, and a plan that fails leaves nothing', async ({ page }) => {
    await compose(page, name => name, []);
    const scenes = async () => (await project(page)).scenes.length;
    const before = await scenes();
    const { plan } = await tool(page, 'sas_create_plan', { type: 'scene_create', sceneName: 'Bridge', bars: 4 }) as { plan: Record<string, unknown> };
    const carryOut = async (nonce: number, second: Record<string, unknown>) => {
      const steps = [{ id: 'a', type: 'scene_create', inputs: { name: 'Bridge', barLength: 4 } }, { id: 'b', type: 'scene_rename', inputs: second }];
      const { jobId } = await tool(page, 'sas_apply_plan', { plan: { ...plan, steps, rollback: { strategy: 'checkpoint_undo' } }, nonce });
      let job: { status?: string } = {};
      await expect.poll(async () => { job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.status; }, { timeout: 30_000 }).not.toMatch(/running|pending|queued/);
      return job.status;
    };
    expect(await carryOut(1, { sceneId: '${steps.a.outputs.sceneId}', newName: 'Middle 8' })).toBe('completed');
    expect(await scenes()).toBe(before + 1);
    await expect(page.locator('[data-testid="vertical-scene-nav-scene"][title^="Middle 8"]'), 'the page shows it').toBeVisible();
    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo())).ok).toBe(true);
    await expect.poll(scenes, 'both steps are one').toBe(before);
    await carryOut(2, { sceneId: 'No Such Scene', newName: 'X' });
    await expect.poll(scenes, 'a failed plan is taken back').toBe(before);
  });

  test('a plan to hear a scene, asked for in words, can be carried out: it writes the sound of the chosen scene', async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const { plan } = await tool(page, 'sas_create_plan', { intent: 'play it' });
    const done = await settled(page, 'sas_apply_plan', { plan });
    const file = /file:\/\/([^"]+\.wav)/.exec(JSON.stringify(done))?.[1];
    expect(file, `a file with the sound: ${JSON.stringify(done).slice(0, 400)}`).toBeTruthy();
    expect(pitchOf(fileURLToPath(`file://${file!}`))).toBeCloseTo(480, -1);
    const other = await page.evaluate(() => (window as unknown as Studio).electronAPI.tools.execute('sas_create_plan', { intent: 'balance the mix' }));
    expect([other.result?.success, other.result?.message], 'words that match no plan make none').toEqual([false, expect.stringContaining('No plan was made')]);
  });
});
