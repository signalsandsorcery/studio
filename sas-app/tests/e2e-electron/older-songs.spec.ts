import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { apiReady, SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { heard, panel, play, tone, tool } from './tones';

/**
 * Songs that older engines wrote, one for each project format that is kept (fixtures/older-songs: some hold
 * edits that were never saved, and one an arrangement that cannot be read). Each opens as it was, takes a sound, is saved, and opens again.
 */

const OLDER: Record<string, { format: number; scene: string; tracks: string[]; arranged?: boolean }> = {
  'format-2': { format: 2, scene: 'Verse', tracks: ['Kick', 'Hat'] },
  'format-6': { format: 6, scene: 'Verse', tracks: ['Kick', 'Hat'] },
  'format-7': { format: 7, scene: 'Verse', tracks: ['Kick 2'] },
  'format-7-arranged': { format: 7, scene: 'S', tracks: ['T'], arranged: true },
  'format-8': { format: 8, scene: 'Verse', tracks: ['Kick 2'] },
  'format-9': { format: 9, scene: 'Verse', tracks: ['Kick 2'] },
};
const formatOf = (path: string): number => (JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as { formatVersion: number }).formatVersion;

type Track = { trackId?: string; id: string; name: string };
const tracksOf = async (page: Page): Promise<Track[]> => (await tool(page, 'dsl_list_tracks', { nonce: Math.random() })).tracks as Track[];

test.describe('Songs of older versions in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('every older song opens as it was, is heard, saved and opened again', async ({ page }, info) => {
    await apiReady(page);
    for (const [name, was] of Object.entries(OLDER)) await test.step(name, async () => {
      const path = join(info.outputPath(name), 'Song.sasproject');
      mkdirSync(info.outputPath(name), { recursive: true });
      cpSync(join(__dirname, 'fixtures/older-songs', name, 'Song.sasproject'), path, { recursive: true });
      expect(formatOf(path)).toBe(was.format);

      const holds = async (when: string, more: string[]) => {
        await tool(page, 'project_open', { path, nonce: Math.random() });
        const scenes = (await tool(page, 'scene_get_all', { nonce: Math.random() })).scenes as { id?: string; sceneId?: string; name: string }[];
        expect(scenes.map(({ name }) => name), `${name}: the scenes ${when}`).toEqual([was.scene]);
        const { readOnly, notices } = await tool(page, 'project_get_status', { nonce: Math.random() }) as { readOnly: boolean; notices: { kind: string; banner?: { title: string } | null }[] };
        expect(readOnly).toBe(false);
        expect(notices.map(({ banner }) => banner?.title).filter(title => title && title !== 'Project upgraded')).toEqual(name === 'format-2' ? ['An arrangement cannot be changed'] : []);
        const id = String(scenes[0]!.sceneId ?? scenes[0]!.id);
        await tool(page, 'scene_activate', { sceneId: id, nonce: Math.random() });
        expect((await tracksOf(page)).map(({ name }) => name).sort(), `${name}: the tracks ${when}`).toEqual([...was.tracks, ...more].sort());
        if (was.arranged) expect((await tool(page, 'arrangement_get', { nonce: Math.random() })).instances, `${name}: the arrangement ${when}`).toHaveLength(1);
        return id;
      };
      const sceneId = await holds('as it was', []);

      const samplePath = info.outputPath(`${name}.wav`);
      writeFileSync(samplePath, tone(480, 0.1));
      const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'New', role: 'pads' }) as { id: string };
      await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name: 'Tone', zones: [{ samplePath, rootKey: 60, minKey: 0, maxKey: 127 }] });
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }] });
      const listen = async () => {
        await play(page);
        const { level } = await heard(page, 1.5);
        await tool(page, 'dsl_stop', { nonce: Math.random() });
        return level;
      };
      const level = await listen();
      expect(level, `${name} is heard`).toBeGreaterThan(-40);
      await tool(page, 'project_save', { nonce: Math.random() });
      expect(formatOf(path), 'saved in the present format').toBeGreaterThan(was.format);
      await tool(page, 'project_close', { nonce: Math.random() });

      await holds('after it was saved', ['New']);
      expect(await listen(), `${name} is heard again`).toBeCloseTo(level, 0);
      expect(JSON.stringify(await panel(page, SYNTH, sceneId, 'readMidiNotes', id)), 'its note').toMatch(/"pitch":60/);
      await tool(page, 'project_close', { nonce: Math.random() });
      expect(existsSync(path)).toBe(true);
    });
  });
});
