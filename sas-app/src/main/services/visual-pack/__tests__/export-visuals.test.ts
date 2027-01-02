import fs from 'fs';
import os from 'os';
import path from 'path';

import type { Storyboard } from '../../../../shared/sasplay/song-visuals';
import { exportNotes, visualsForExport, writtenSceneIds } from '../export-visuals';
import { storyboardStoreIn, type StoryboardStore } from '../storyboard-store';

const sha256 = 'ab'.repeat(32);
const clip = (inMs: number) => ({ film: 'film', inMs, outMs: inMs + 3000, tailHandleMs: 0, overflow: 'crossfade-loop' as const, focalPoint: [0.5, 0.5] as const });
const board: Storyboard = {
  version: 1, joinStyle: 'dissolve',
  films: { film: { fileName: 'a-stage-11111111.mp4', sha256, bytes: 9, width: 1280, height: 720, durationMs: 60000, gopMs: 1000, mime: 'video/mp4', codecs: 'avc1.64001f' } },
  clips: { 'scene-1': { ...clip(0), poster: { fileName: 'scene-1-poster-22222222.webp', sha256 } }, 'scene-2': clip(3000), 'scene-3': clip(6000) },
};

describe('what an export takes from the storyboard', () => {
  let root = '';
  let store: StoryboardStore;
  const ready = async (names = ['a-stage-11111111.mp4', 'scene-1-poster-22222222.webp']) => {
    const folder = await store.packFolder('p1');
    for (const name of names) fs.writeFileSync(path.join(folder, name), 'x');
  };
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'export-visuals-'));
    store = storyboardStoreIn(root);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('the writers name the pieces scene-1, scene-2, ...', () => {
    expect(writtenSceneIds(3)).toEqual(['scene-1', 'scene-2', 'scene-3']);
    expect(writtenSceneIds(0)).toEqual([]);
  });

  it('a project that never had pictures: nothing, no words, and nothing made on disk', async () => {
    expect(await visualsForExport(store, 'p1', 3)).toEqual({ visuals: null, notes: [], pack: null });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('a storyboard with its files and an address: the objects, the files to put there, and the sentence that says so', async () => {
    await store.write('p1', { storyboard: board, baseAddress: 'https://media.example.org/films' });
    await ready();
    const made = await visualsForExport(store, 'p1', 3);
    expect(Object.keys(made.visuals!.scenes)).toEqual(['scene-1', 'scene-2', 'scene-3']);
    expect(made.pack).toEqual({ folder: path.join(root, 'p1'), files: ['a-stage-11111111.mp4', 'scene-1-poster-22222222.webp'], baseAddress: 'https://media.example.org/films' });
    expect(made.notes).toEqual(['The song names 2 picture files at https://media.example.org/films. Put the files of the pictures folder there before you publish the song.']);
  });

  it('when the writer gave the clips to other parts than the arrangement\'s, the report says so after its notes', async () => {
    await store.write('p1', { storyboard: board, baseAddress: 'visuals' });
    await ready();
    const taken = await visualsForExport(store, 'p1', 2);
    expect(exportNotes(taken, 'written')).toEqual(taken.notes);
    expect(exportNotes(taken, undefined)).toEqual(taken.notes);
    const said = exportNotes(taken, 'refitted');
    expect(said.slice(0, -1)).toEqual(taken.notes);
    expect(said[said.length - 1]).toMatch(/^A published song has 3 to 15 parts of at most two minutes, so this one was divided differently from its arrangement: every part shows the stretch of film that plays under it/);
  });

  it('no address yet: the song goes out without pictures, and says what to do', async () => {
    await store.write('p1', { storyboard: board, baseAddress: '' });
    await ready();
    expect(await visualsForExport(store, 'p1', 3)).toEqual({
      visuals: null, pack: null, notes: ['The song was written without its pictures: say where the pictures will stand, then export again.'],
    });
  });

  it('a shorter arrangement: clips of parts that are gone are left out, and counted', async () => {
    await store.write('p1', { storyboard: board, baseAddress: 'visuals' });
    await ready();
    const made = await visualsForExport(store, 'p1', 2);
    expect(Object.keys(made.visuals!.scenes)).toEqual(['scene-1', 'scene-2']);
    expect(made.notes[0]).toBe('The arrangement has changed since the storyboard was made: 1 of its 3 clips belong to no part of the song now and were left out.');
    expect((await visualsForExport(store, 'p1', 0)).visuals).toBeNull();
    // parts that are not named (an older caller) are taken by their place alone
    expect(Object.keys((await visualsForExport(store, 'p1', [null, undefined, 'anything'])).visuals!.scenes)).toEqual(['scene-1', 'scene-2', 'scene-3']);
  });

  it('a missing film: without pictures, and the file is named', async () => {
    await store.write('p1', { storyboard: board, baseAddress: 'visuals' });
    await ready(['scene-1-poster-22222222.webp']);
    const made = await visualsForExport(store, 'p1', 3);
    expect(made.visuals).toBeNull();
    expect(made.notes).toEqual(['The song was written without its pictures: a file of the storyboard is missing (a-stage-11111111.mp4). Make the film ready again.']);
  });

  it('a damaged record or a store that fails never fails the export', async () => {
    fs.writeFileSync(path.join(await store.packFolder('p1'), 'storyboard.json'), '{ damaged');
    const damaged = await visualsForExport(store, 'p1', 3);
    expect(damaged.visuals).toBeNull();
    expect(damaged.notes[0]).toMatch(/could not be read and was set aside/);
    const failing: StoryboardStore = { ...store, read: async () => { throw new Error('the disk is gone'); } };
    expect(await visualsForExport(failing, 'p1', 3)).toEqual({ visuals: null, pack: null, notes: ['The song was written without its pictures: the disk is gone'] });
  });
});
