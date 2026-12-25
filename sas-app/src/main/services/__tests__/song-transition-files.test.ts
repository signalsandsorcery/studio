/** @jest-environment node */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockHome = { dir: '' };
jest.mock('../../../shared/paths', () => ({ ...jest.requireActual<object>('../../../shared/paths'), getConsistentUserDataPath: () => mockHome.dir }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { coreArrangementTarget } from '../core-arrangement-transport';
import { _setCoreArrangementListingForTests, arrangementListing } from '../core-arrangement-doc';
import { activeCoreDocument } from '../core-document-runtime';
import { setCurrentCoreProject } from '../core-project-state';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { copyTransitions, placeKey, songTransitionFiles as files } from '../song-transition-files';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transition-files-'));
  mockHome.dir = path.join(dir, 'app');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A project's folder with this id in it. */
function project(name: string, uuid: string): { uuid: string; folder: string } {
  const folder = path.join(dir, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({ id: uuid }));
  return { uuid, folder };
}
type Place = ReturnType<typeof project>;
const list = (...ids: string[]): string => JSON.stringify({ version: 1, pairs: { 'a>b': { chosen: ids[0] ?? null, all: ids.map((id) => ({ id })) } } });
const has = async (place: Place & { known?: boolean }): Promise<string[]> => {
  const { pairs } = JSON.parse(await files.index(placeKey(place)) ?? '{"pairs":{}}') as { pairs: Record<string, { all: { id: string }[] }> };
  return Object.values(pairs).flatMap(({ all }) => all.map(({ id }) => id));
};
const keep = (place: Place & { known?: boolean }, ...ids: string[]): Promise<void> => files.keepIndex(placeKey(place), list(...ids));
const sound = (id: string): Promise<string> => files.write(id, new Uint8Array([1, 2]));
/** As the tab does it: out of the list, then the sound. */
async function remove(place: Place, id: string): Promise<void> {
  await keep(place, ...(await has(place)).filter((one) => one !== id));
  await files.remove(id, 'file');
}
const plays = (id: string): Promise<boolean> => files.read(id, 'file').then(() => true, () => false);

describe('a project’s transitions on this computer', () => {
  it('Save As: the copy begins with them, and what is removed in one of the two stays in the other, with its sound', async () => {
    const [song, copy] = [project('Song', 'one'), project('Copy', 'two')];
    await sound('t-1');
    await keep(song, 't-1');
    // Asked for at once: the copy's list is there first.
    void copyTransitions(song, copy);
    expect(await has(copy)).toEqual(['t-1']);
    await remove(copy, 't-1');
    expect([await has(copy), await has(song), await plays('t-1')]).toEqual([[], ['t-1'], true]);
    await remove(song, 't-1');
    expect([await has(song), await plays('t-1')]).toEqual([[], false]);
  });

  it('a folder copied outside the app: a list of its own while both have one id, and the copy keeps that when it gets its own id', async () => {
    const [song, copy] = [project('Song', 'one'), project('Song copy', 'one')];
    await sound('t-1');
    await sound('t-2');
    await keep(song, 't-1', 't-2');
    expect(await has(copy)).toEqual(['t-1', 't-2']);
    await remove(copy, 't-1');
    expect([await has(copy), await has(song), await plays('t-1')]).toEqual([['t-2'], ['t-1', 't-2'], true]);
    const own = project('Song copy', 'two');
    await copyTransitions({ uuid: 'one', folder: copy.folder }, own);
    expect([await has(own), await has(song)]).toEqual([['t-2'], ['t-1', 't-2']]);
  });

  it('a moved or renamed folder has them all, and no second list is made', async () => {
    const song = project('Song', 'one');
    await keep(song, 't-1');
    const moved = { uuid: 'one', folder: path.join(dir, 'Moved') };
    fs.renameSync(song.folder, moved.folder);
    expect(await has(moved)).toEqual(['t-1']);
    await keep(moved, 't-1', 't-2');
    expect(fs.readdirSync(path.join(mockHome.dir, 'song-transitions'))).toEqual(['one.json']);
  });

  it('when the disk of the other folder is away nobody knows whether it was moved: each has its own list', async () => {
    const away = { uuid: 'one', folder: path.join(dir, 'disk', 'Song') };
    await keep(away, 't-1');
    const here = project('Song', 'one');
    await sound('t-1');
    await remove(here, 't-1');
    project('disk/Song', 'one');
    expect([await has(here), await has(away), await plays('t-1')]).toEqual([[], ['t-1'], true]);
  });

  it('a stick that comes back under another letter: where the engine knows the project there is one list, on the way back too', async () => {
    const e = { uuid: 'one', folder: path.join(dir, 'stick E', 'Song'), known: true };
    const f = { uuid: 'one', folder: path.join(dir, 'stick F', 'Song'), known: true };
    await keep(e, 't-1');
    expect(await has(f)).toEqual(['t-1']);
    await keep(f, 't-1', 't-2');
    expect(await has(e)).toEqual(['t-1', 't-2']);
    expect(fs.readdirSync(path.join(mockHome.dir, 'song-transitions'))).toEqual(['one.json']);
  });

  it('the engine is sure only when it says so: not for a copy, nor for a disk that it cannot name', () => {
    installFakeCore(new FakeCore());
    _setCoreArrangementListingForTests(() => [arrangementListing('77777777-7777-4777-8777-777777777777')]);
    try {
      const { state } = activeCoreDocument()!;
      const known = (now: 'ok' | 'unverified' | null): boolean | undefined => {
        setCurrentCoreProject({ ...state, identity: now && { state: now, why: null, copiedFrom: null, retryable: false, otherPath: null, errno: null } });
        const target = coreArrangementTarget();
        return target.ok ? target.target.place?.known : undefined;
      };
      expect([known('ok'), known('unverified'), known(null)]).toEqual([true, false, false]);
    } finally {
      _setCoreArrangementListingForTests(null);
      uninstallFakeCore();
    }
  });

  it('a list that another program holds for a moment is waited for', async () => {
    const song = project('Song', 'one');
    await keep(song, 't-1');
    const read = jest.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(Object.assign(Error('held'), { code: 'EBUSY' }));
    await expect(has(song)).resolves.toEqual(['t-1']);
    read.mockRestore();
  });

  it('a list that cannot be read may have the sound: it stays', async () => {
    const song = project('Song', 'one');
    await sound('t-1');
    await keep(song, 't-1');
    fs.mkdirSync(path.join(mockHome.dir, 'song-transitions', 'damaged.json'));
    await expect(remove(song, 't-1')).rejects.toThrow();
    expect(await plays('t-1')).toBe(true);
  });

  it('a list of an older version is filed by the folder: it is found, and filed anew', async () => {
    const song = project('Song', 'one');
    const lists = path.join(mockHome.dir, 'song-transitions');
    fs.mkdirSync(lists, { recursive: true });
    fs.writeFileSync(path.join(lists, `${encodeURIComponent(`core:${song.folder}`)}.json`), list('t-1'));
    expect(await has(song)).toEqual(['t-1']);
    expect(fs.readdirSync(lists)).toEqual(['one.json']);
  });
});
