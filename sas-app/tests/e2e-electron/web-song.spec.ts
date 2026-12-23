import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { buildSasplayZip } from '../../src/renderer/services/browserSasplayExport';
import { apiReady, openPanel, SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { panel, readWav, tone } from './tones';

/*
 * A song file saved by Studio on the Web opens on Desktop as a new project. The file is made by the Web's own writer;
 * what came across is read from the open project, and is there after it was closed and opened again. The project that
 * was open before, and the file, are not changed. What Desktop has no place for is said by name.
 */

type Reply = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
type Project = { id: string; path: string; name: string; tempo: number; active_scene_id: string | null; scenes: Array<{ id: string; displayName: string }> };
type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  projectBinding: { getCurrentProject(): Promise<{ project: Project | null }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string | null): Promise<unknown> };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<{ error?: string; result?: Reply }> };
  undo: { undo(): Promise<{ ok: boolean; error?: string }>; redo(): Promise<{ ok: boolean; error?: string }> };
} };

const BASS = '@signalsandsorcery/bass-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
const LOOPS = '@signalsandsorcery/loops';
const INSTRUMENTS = '@signalsandsorcery/instrument-generator';

const run = async (page: Page, method: string, params: Record<string, unknown> = {}): Promise<Reply> => {
  const reply = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  return reply.result ?? { success: false, error: reply.error };
};
const done = async (page: Page, method: string, params: Record<string, unknown> = {}): Promise<Reply> => {
  const reply = await run(page, method, params);
  expect(reply.success, `${method}: ${reply.error ?? reply.message ?? 'refused'}`).toBe(true);
  return reply;
};
const project = async (page: Page) => (await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project;
const scenesOf = async (page: Page) => (await project(page))!.scenes.map(({ id, displayName }) => ({ id, name: displayName }));

const track = (id: string, more: Record<string, unknown>) => ({
  id, pluginId: SYNTH, sceneId: 'verse', name: id, role: 'lead', contentType: 'midi', volume: 0.75, pan: 0, muted: false, soloed: false, ...more,
});

test.describe('A Web song in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(110_000);

  test('opens as a new project with its scenes, tracks and notes, and says what did not come across', async ({ page }, info) => {
    const file = info.outputPath('My web song.sasplay');
    const notes = [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 }, { pitch: 67, startBeat: 1.5, durationBeats: 0.5, velocity: 70 }];
    writeFileSync(file, buildSasplayZip({
      projectId: 'web-1', projectName: 'My web song', bpm: 93, activeSceneId: 'chorus',
      scenes: [
        { id: 'verse', name: 'Verse', bars: 2, timeSignature: '4/4', contractPrompt: 'warm lofi', key: { tonic: 'A', mode: 'minor' }, chords: ['A:min7', 'F'] },
        { id: 'chorus', name: 'Chorus', bars: 4, timeSignature: '4/4', contractPrompt: 'bright' },
      ],
      tracks: [
        track('Lead', { midiClip: { notes }, meta: { fx: [{ pluginId: 'web-reverb', enabled: true, params: { mix: 0.4 } }] } }),
        track('Low', { pluginId: BASS, sceneId: 'chorus', role: 'bass', midiClip: { notes: notes.slice(0, 1) } }),
        track('Break', { pluginId: LOOPS, contentType: 'sample' }),
      ],
    } as never).bytes);
    const saved = readFileSync(file);

    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    await done(page, 'scene_create', { name: 'Mine' });
    const before = (await project(page))!;
    const mine = await scenesOf(page);

    const opened = await done(page, 'project_open', { path: file });
    expect(opened.changes).toMatchObject({ outcome: 'imported', kind: 'core' });
    const now = (await project(page))!;
    expect(now.id).not.toBe(before.id);
    expect(now.name).toContain('My web song');
    expect(opened.message, 'its effect is named by its track').toMatch(/effects are not in the desktop app[^(]*\(Lead\)/);
    expect(opened.message).toContain('Break');
    expect(opened.message, 'a track without its Web sound is named').toMatch(/(default instrument|silent until you choose)[^.]*Lead/);

    const check = async (): Promise<string> => {
      const scenes = await scenesOf(page);
      expect((await project(page))!.tempo).toBe(93);
      expect(scenes.map((s) => s.name)).toEqual(['Verse', 'Chorus']);
      expect((await project(page))!.active_scene_id).toBe(scenes[1].id);
      const tracks = await page.evaluate(([p, s]) => (window as unknown as Studio).electronAPI.pluginHost.invoke(p, 'getPluginTracks', [], s), [SYNTH, scenes[0].id] as const) as Array<{ id: string; name: string }>;
      expect(tracks.map((t) => t.name)).toEqual(['Lead']);
      const clip = await page.evaluate(([p, s, t]) => (window as unknown as Studio).electronAPI.pluginHost.invoke(p, 'readMidiNotes', [t], s), [SYNTH, scenes[0].id, tracks[0].id] as const) as { clips?: Array<{ notes: Array<Record<string, number>> }> };
      expect(clip.clips?.[0]?.notes.map(({ pitch, startBeat, durationBeats }) => ({ pitch, startBeat, durationBeats })))
        .toEqual(notes.map(({ pitch, startBeat, durationBeats }) => ({ pitch, startBeat, durationBeats })));
      return scenes[0].id;
    };
    const verse = await check();

    // By hand: the row is there to use.
    await page.reload();
    await apiReady(page);
    await done(page, 'scene_activate', { sceneId: verse });
    await openPanel(page, 'synths');
    await expect(page.getByTestId('accordion-section-synths').getByTestId('sdk-track-row-wrapper')).toHaveCount(1);
    await done(page, 'scene_activate', { sceneId: (await scenesOf(page))[1].id });

    await done(page, 'project_save');
    await done(page, 'project_close');
    await done(page, 'project_open', { path: now.path });
    await check();

    await done(page, 'project_open', { path: before.path });
    expect(await scenesOf(page), 'the project that was open is as it was').toEqual(mine);
    expect(readFileSync(file).equals(saved), 'the file is as it was').toBe(true);
    expect(existsSync(now.path)).toBe(true);
  });

  test('ducking, Motion and a volume curve come across, and are heard', async ({ page }, info) => {
    const file = info.outputPath('Shaped.sasplay');
    const held = { midiClip: { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }] } };
    const bus = { volumeDb: 0, muted: false, soloed: false };
    writeFileSync(file, buildSasplayZip({
      projectId: 'web-2', projectName: 'Shaped', bpm: 120, activeSceneId: 'ducked',
      scenes: [
        { id: 'ducked', name: 'Ducked', bars: 4, timeSignature: '4/4', panelBuses: { [SYNTH]: { ...bus, duck: { amount: 1, presetId: 'hard', source: 'kicks', length: '1/4' } } } },
        { id: 'moving', name: 'Moving', bars: 4, timeSignature: '4/4', panelBuses: { [SYNTH]: { ...bus, motion: { amount: 1, target: 'amp', mode: 'lfo', shape: 'square', rateQn: 4 } } } },
        { id: 'fading', name: 'Fading', bars: 4, timeSignature: '4/4' },
      ],
      tracks: [
        track('Bed', { sceneId: 'ducked', ...held }),
        track('Kick', { sceneId: 'ducked', pluginId: DRUMS, role: 'kick', midiClip: { notes: [1, 5, 9].map((startBeat) => ({ pitch: 36, startBeat, durationBeats: 0.25, velocity: 110 })) } }),
        track('Wave', { sceneId: 'moving', ...held }),
        track('Fade', { sceneId: 'fading', ...held, meta: { volumeLane: [{ time: 0, db: 0 }, { time: 2, db: 0 }, { time: 4, db: -40 }] } }),
      ],
    } as never).bytes);
    const opened = await done(page, 'project_open', { path: file });
    expect(opened.message ?? '').not.toMatch(/Ducking|Motion|volume curve/);

    const change = async (which: 'undo' | 'redo', scenes: number) => {
      const r = await page.evaluate((w) => (window as unknown as Studio).electronAPI.undo[w](), which);
      expect(r, r.error).toMatchObject({ ok: true });
      await expect.poll(async () => (await scenesOf(page)).length).toBe(scenes);
    };
    await change('undo', 0); // all of it is one step
    await change('redo', 3);

    const wav = info.outputPath('tone.wav');
    writeFileSync(wav, tone(480, 0.25));
    /** How loud the scene's tone is at each of its first 12 beats, from a render. */
    const beats = async (name: string): Promise<number[]> => {
      const sceneId = (await scenesOf(page)).find((s) => s.name === name)!.id;
      const [{ id }] = await panel(page, SYNTH, sceneId, 'getPluginTracks') as Array<{ id: string }>;
      await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name, zones: [{ samplePath: wav, rootKey: 60, minKey: 0, maxKey: 127 }] });
      const { audio } = (await done(page, 'sas_render_preview', { sceneId, refresh: true, nonce: Math.random() })).changes as { audio: { url: string } };
      const { rate, left } = readWav(fileURLToPath(audio.url));
      return Array.from({ length: 12 }, (_, beat) => {
        const heard = left.subarray(Math.round((beat + 0.05) * 0.5 * rate), Math.round((beat + 0.15) * 0.5 * rate));
        return Math.sqrt(heard.reduce((sum, v) => sum + v * v, 0) / heard.length);
      });
    };
    const low = (levels: number[]) => levels.flatMap((v, beat) => (v < Math.max(...levels) * 0.6 ? [beat] : []));

    const ducked = await beats('Ducked');
    expect(Math.max(...ducked), 'the tone is heard').toBeGreaterThan(0.01);
    expect(low(ducked), 'it dips at the kicks').toEqual([1, 5, 9]);
    const moving = low(await beats('Moving'));
    expect(moving.length, `Motion turns it down for some beats: ${moving}`).toBeGreaterThanOrEqual(4);
    expect(moving.length).toBeLessThanOrEqual(8);
    const fading = await beats('Fading');
    expect(fading[3]! / fading[0]!, 'level until the curve falls').toBeCloseTo(1, 1);
    expect(20 * Math.log10(fading[9]! / fading[0]!), 'and 40 dB down after it').toBeCloseTo(-40, 0);
  });

  test('tracks with your own samples say which files are missing, and play once they have a sound', async ({ page }, info) => {
    const file = info.outputPath('Own sounds.sasplay');
    const at = (pitch: number) => ({ midiClip: { notes: [{ pitch, startBeat: 0, durationBeats: 8, velocity: 100 }] } });
    writeFileSync(file, buildSasplayZip({
      projectId: 'web-3', projectName: 'Own sounds', bpm: 120, activeSceneId: 'verse',
      scenes: [{ id: 'verse', name: 'Verse', bars: 4, timeSignature: '4/4' }],
      tracks: [
        track('My kick', { pluginId: DRUMS, role: 'kick', ...at(36), meta: { presetId: `own:drum:${'a'.repeat(64)}` } }),
        track('My keys', { pluginId: INSTRUMENTS, ...at(60), meta: { presetId: `own:60:${'b'.repeat(64)}` } }),
        track('Stock hat', { pluginId: DRUMS, role: 'hats', ...at(42), meta: { presetId: 'grimoire:hat' } }),
      ],
    } as never).bytes);
    const opened = await done(page, 'project_open', { path: file });
    expect(opened.message).toMatch(/your own samples[^:]*holds no audio[^:]*: My kick, My keys\./);
    expect(opened.message, 'the other sentence keeps the other track').toMatch(/silent until you choose a sound for them: Stock hat\./);

    const [{ id: sceneId }] = await scenesOf(page);
    const peak = async () => {
      const { audio } = (await done(page, 'sas_render_preview', { sceneId, refresh: true, nonce: Math.random() })).changes as { audio: { url: string } };
      return readWav(fileURLToPath(audio.url)).left.reduce((most, v) => Math.max(most, Math.abs(v)), 0);
    };
    expect(await peak(), 'silent, not another sound').toBe(0);

    const wav = info.outputPath('keys.wav');
    writeFileSync(wav, tone(480, 0.25));
    const [{ id }] = await panel(page, INSTRUMENTS, sceneId, 'getPluginTracks') as Array<{ id: string }>;
    await panel(page, INSTRUMENTS, sceneId, 'setTrackInstrumentSampler', id, { name: 'My keys', zones: [{ samplePath: wav, rootKey: 60, minKey: 0, maxKey: 127 }] });
    expect(await peak(), 'its notes play the sound it gets').toBeGreaterThan(0.01);
  });

  test('a file that is no song is refused, and the open project stays open', async ({ page }, info) => {
    const file = info.outputPath('Broken.sasplay');
    writeFileSync(file, 'no song');
    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const before = (await project(page))!.id;
    expect(await run(page, 'project_open', { path: file })).toMatchObject({ success: false, error: 'web_song_file' });
    expect((await project(page))!.id).toBe(before);
  });
});
