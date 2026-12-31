import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { apiReady, openPanel, project, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { heard, panel, play, settled, silent, tool } from './tones';

/*
 * Transitions and risers on Desktop, heard at the master output. One scene's loop is on the left only and the other's
 * on the right only, so a crossfade is the sound going from left to right. Loops need no model to write a bridge.
 */

const LOOPS = '@signalsandsorcery/loops';
const RATE = 48_000;
type Api = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number }> };
  deck: { getPhase(deck: string): Promise<{ data?: { phase: number } }> };
  undo: { undo(): Promise<{ ok: boolean; label?: string }> };
} };

/** A steady tone on one side only, or on both: a stereo 16-bit WAV. */
function sideWav(seconds: number, left: number, right: number): Buffer {
  const frames = Math.round(RATE * seconds);
  const b = Buffer.alloc(44 + frames * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 4, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const s = 32767 * Math.sin((2 * Math.PI * 480 * i) / RATE);
    b.writeInt16LE(Math.round(s * left), 44 + i * 4);
    b.writeInt16LE(Math.round(s * right), 46 + i * 4);
  }
  return b;
}

/** The loudest of each side in each quarter of the scene's loop, over two passes, in dB. */
const quarters = (page: Page, seconds: number) => page.evaluate(async time => {
  const { masterMonitor, deck } = (window as unknown as Api).electronAPI;
  const out = Array.from({ length: 4 }, () => ({ left: -120, right: -120 }));
  await new Promise(resolve => setTimeout(resolve, 1000));
  for (const end = performance.now() + time; performance.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) {
    const phase = (await deck.getPhase('loop-a')).data?.phase ?? 0;
    // The first half of a quarter still holds the peak of the one before it.
    if ((phase * 4) % 1 < 0.5) continue;
    const { leftDb, rightDb } = await masterMonitor.getLevels();
    const quarter = out[Math.min(3, Math.floor(phase * 4))]!;
    quarter.left = Math.max(quarter.left, leftDb);
    quarter.right = Math.max(quarter.right, rightDb);
  }
  return out;
}, seconds * 2000);

/** A tool that answers with a job: wait until the job is done. */
async function job(page: Page, name: string, params: Record<string, unknown>): Promise<void> {
  const { jobId } = await tool(page, name, params);
  expect(jobId, `${name} starts a job`).toBeTruthy();
  await tool(page, 'wait_for_job', { jobId, timeoutMs: 40_000 });
}

test.describe('Transitions in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(210_000);

  test('a crossfade goes from one scene\'s loop to the other\'s, a fade out ends in silence, both are saved and undone', async ({ page }, info) => {
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.binding.newProject())).success).toBe(true);
    const activate = async (sceneId: string) => {
      await tool(page, 'scene_activate', { sceneId });
      await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
    };
    for (const [name, left, right] of [['From', 0.1, 0], ['To', 0, 0.1]] as const) {
      const sceneId = String((await tool(page, 'scene_create', { name })).sceneId);
      await activate(sceneId);
      await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
      const file = info.outputPath(`${name} loop 120bpm.wav`);
      writeFileSync(file, sideWav(8, left, right));
      const { samples } = await panel(page, LOOPS, sceneId, 'importSamples', [file]) as { samples: { id: string }[] };
      await panel(page, LOOPS, sceneId, 'createSampleTrack', samples[0]!.id, { name: `${name} loop` });
    }
    const transition = String((await tool(page, 'create_transition_scene', { fromScene: 'From', toScene: 'To', barLength: 4 })).sceneId);
    await activate(transition);
    await page.reload();
    await apiReady(page);
    const layers = async () => (await panel(page, LOOPS, transition, 'getPluginTracks') as { id: string }[]).length;
    const play = page.getByTestId('deck-play-button').first();

    await job(page, 'transition_add_crossfade', { originTrack: 'From loop', targetTrack: 'To loop', transitionScene: transition });
    expect(await layers(), 'a layer for each side').toBe(2);
    await play.click();
    const across = await quarters(page, 8);
    expect(across[0]!.left - across[0]!.right, 'it begins on the left').toBeGreaterThan(6);
    expect(across[3]!.right - across[3]!.left, 'and ends on the right').toBeGreaterThan(6);
    await play.click();

    // Closed and opened again it sounds the same.
    const { path: at } = await project(page) as unknown as { path: string };
    await tool(page, 'project_close', {});
    await tool(page, 'project_open', { path: at });
    await expect.poll(async () => (await project(page).catch(() => null) as { path?: string } | null)?.path).toBe(at);
    await activate(transition);
    await play.click();
    const again = await quarters(page, 8);
    for (const i of [0, 1, 2, 3]) expect(Math.abs(again[i]!.left - across[i]!.left), `quarter ${i + 1} after reopening`).toBeLessThan(2);
    await play.click();

    // Moved late, the first loop still leads in the third quarter, where the other one led before; Undo brings that back.
    expect(across[2]!.right - across[2]!.left).toBeGreaterThan(1);
    await tool(page, 'transition_move', { target: 'From loop', sliderPos: 0.95, transitionScene: transition });
    await play.click();
    const late = await quarters(page, 8);
    expect(late[2]!.left - late[2]!.right, 'later than before').toBeGreaterThan(1);
    await play.click();
    expect(await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo())).toMatchObject({ ok: true, label: 'Move crossfade' });
    await play.click();
    const back = await quarters(page, 8);
    expect(Math.abs(back[2]!.left - across[2]!.left), 'as before the move').toBeLessThan(2);
    await play.click();

    // Deleted by hand, both layers go; one Undo brings both back, with their sound.
    await openPanel(page, 'samples');
    await page.getByTestId('crossfade-delete-button').click();
    await expect(page.getByTestId('crossfade-delete-confirm-message')).toContainText('Undo brings it back');
    await page.getByTestId('crossfade-delete-confirm-confirm').click();
    await expect.poll(layers, 'the pair is gone').toBe(0);
    expect(await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo())).toMatchObject({ ok: true });
    await expect.poll(layers, 'one Undo, both layers').toBe(2);
    await expect(page.getByTestId('crossfade-track-row'), 'shown as a pair').toHaveCount(1);
    await play.click();
    const brought = await quarters(page, 8);
    expect(Math.abs(brought[0]!.left - across[0]!.left), 'the first layer is heard').toBeLessThan(2);
    expect(Math.abs(brought[3]!.right - across[3]!.right), 'and the second').toBeLessThan(2);
    await play.click();

    await tool(page, 'transition_remove', { target: 'From loop', transitionScene: transition });
    expect(await layers(), 'the pair is gone').toBe(0);
    await job(page, 'transition_add_fade', { track: 'From loop', direction: 'out', transitionScene: transition });
    expect(await layers()).toBe(1);
    await play.click();
    const fade = await quarters(page, 8);
    expect(fade[0]!.left, 'the fade begins loud').toBeGreaterThan(-30);
    expect(fade[0]!.left - fade[3]!.left, 'and ends quiet').toBeGreaterThan(10);
    await play.click();
    const undone = await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo());
    expect(undone).toMatchObject({ ok: true, label: 'Add fade' });
    await expect.poll(layers, 'one Undo takes the fade away').toBe(0);
  });

  test('a riser ends where the scene ends, and is silent before it begins', async ({ page }, info) => {
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Build' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
    const folder = info.outputPath('fx');
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'white noise riser fx.wav');
    writeFileSync(file, sideWav(2, 0.1, 0.1));
    await tool(page, 'import_samples', { paths: [file] });
    expect(await tool(page, 'dsl_place_riser', { description: 'white noise riser' })).toMatchObject({ startSeconds: 6, endsAtSeconds: 8 });
    await page.reload();
    await apiReady(page);
    await page.getByTestId('deck-play-button').first().click();
    const heard = await quarters(page, 8);
    expect(heard[3]!.left, 'the last two seconds sound').toBeGreaterThan(-40);
    expect(Math.max(heard[1]!.left, heard[2]!.left), 'the bars before are silent').toBeLessThan(-50);
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo())).ok).toBe(true);
  });

  test('a transition scene between two scenes of the built-in synth keeps each side its own sound, and is heard', async ({ page, electronApp }) => {
    // The bridge between the two parts is written by a model: this stands for it.
    await electronApp.evaluate(() => {
      const real = globalThis.fetch;
      process.env.CLERK_AUTH_TOKEN = 'stand-in';
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.startsWith('http://127.0.0.1')) return real(input, init);
        if (!url.includes('gemini')) return new Response('{}', { status: 404 });
        const notes = Array.from({ length: 8 }, (_, i) => ({ pitch: 60 + i, startBeat: i * 2, durationBeats: 2, velocity: 100 }));
        return Response.json({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ notes }) }, finish_reason: 'stop' }], usage: { total_tokens: 1 }, usage_info: { daily_used: 1, daily_limit: 100 } });
      }) as typeof fetch;
    });
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.binding.newProject())).success).toBe(true);
    const activate = async (sceneId: string) => {
      await tool(page, 'scene_activate', { sceneId });
      await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
    };
    const sounds: string[] = [];
    for (const [name, category] of [['From', 'Basses'], ['To', 'Pads']] as const) {
      const sceneId = String((await tool(page, 'scene_create', { name })).sceneId);
      await activate(sceneId);
      await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
      const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: `${name} lead`, role: 'lead', loadSynth: true }) as { id: string };
      expect(await panel(page, SYNTH, sceneId, 'getTrackInstrument', id), 'the built-in synth, no plug-in').toBeNull();
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 8 }, (_, i) => ({ pitch: 60, startBeat: i * 2, durationBeats: 2, velocity: 100 })) });
      const { presets } = await tool(page, 'dsl_list_presets', { category, limit: 1 }) as { presets: { id: string }[] };
      await settled(page, 'dsl_set_preset', { track: id, preset: presets[0]!.id });
      sounds.push(String(await panel(page, SYNTH, sceneId, 'getRawPluginState', id, 0)));
    }
    expect(new Set(sounds).size).toBe(2);
    const transition = String((await tool(page, 'create_transition_scene', { fromScene: 'From', toScene: 'To', barLength: 4 })).sceneId);
    await activate(transition);
    await settled(page, 'transition_add_crossfade', { originTrack: 'From lead', targetTrack: 'To lead', transitionScene: transition });
    const layers = await panel(page, SYNTH, transition, 'getPluginTracks') as { id: string }[];
    expect(layers).toHaveLength(2);
    const kept: string[] = [];
    for (const { id } of layers) {
      expect(await panel(page, SYNTH, transition, 'getTrackInstrument', id)).toBeNull();
      kept.push(String(await panel(page, SYNTH, transition, 'getRawPluginState', id, 0)));
    }
    expect(kept.sort(), 'each side has the preset of its scene').toEqual(sounds.sort());
    await play(page);
    expect((await heard(page)).level).toBeGreaterThan(-45);
    await play(page);
    await silent(page);
  });
});
