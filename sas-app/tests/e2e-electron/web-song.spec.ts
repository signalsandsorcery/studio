import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { buildSasplayZip } from '../../src/renderer/services/browserSasplayExport';
import { apiReady, openPanel, SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';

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
} };

const BASS = '@signalsandsorcery/bass-generator';
const LOOPS = '@signalsandsorcery/loops';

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

  test('a file that is no song is refused, and the open project stays open', async ({ page }, info) => {
    const file = info.outputPath('Broken.sasplay');
    writeFileSync(file, 'no song');
    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const before = (await project(page))!.id;
    expect(await run(page, 'project_open', { path: file })).toMatchObject({ success: false, error: 'web_song_file' });
    expect((await project(page))!.id).toBe(before);
  });
});
