/**
 * The Video tab's calls with a service that keeps its storyboard in memory: what the window is answered, what it may
 * send, and that a run can be stopped.
 */
import { EMPTY_STORYBOARD, StoryboardError, type Storyboard, type StoryboardClip } from '../../../../shared/sasplay/song-visuals';
import type { SongVisualsProgress } from '../../../../shared/sasplay/song-visuals-view';
import { VisualPackError } from '../visual-pack';
import type { ProjectVisuals, VisualsService } from '../visuals-service';
import { songVisualsCalls, songVisualsView, type SongPart, type SongVisualsDeps } from '../song-visuals-calls';

const film = { fileName: 'film-0a1b2c3d.mp4', sha256: '0a'.repeat(32), bytes: 1000, width: 1280, height: 720, durationMs: 9000, gopMs: 1000, mime: 'video/mp4' as const, codecs: 'avc1.64001f' };
const clip = (inMs: number, madeFor: string): StoryboardClip => ({ film: 'film', inMs, outMs: inMs + 2000, tailHandleMs: 1000, overflow: 'crossfade-loop', focalPoint: [0.5, 0.5], madeFor });
const parts: SongPart[] = [
  { sceneId: 'scene-1', startMs: 0, lengthMs: 2000, madeFor: 'a', name: 'Intro', bars: 4 },
  { sceneId: 'scene-2', startMs: 2000, lengthMs: 2000, madeFor: 'b', name: 'Verse', bars: 4 },
  { sceneId: 'scene-3', startMs: 4000, lengthMs: 2000, madeFor: 'c', name: 'End', bars: 4 },
];

function rig(more: Partial<SongVisualsDeps> = {}) {
  const kept = new Map<string, ProjectVisuals>();
  const of = (projectId: string): ProjectVisuals => kept.get(projectId) ?? { storyboard: EMPTY_STORYBOARD, baseAddress: '', packFolder: `/packs/${projectId}` };
  const asked: unknown[] = [];
  let gate: Promise<void> | null = null;
  const service: VisualsService = {
    read: async (projectId) => of(projectId),
    takeFilm: async (projectId, source, scenes, options) => {
      asked.push(['takeFilm', projectId, source, scenes.map(({ sceneId }) => sceneId)]);
      options?.onProgress?.({ what: 'film', done: 0, of: 1 });
      if (source.endsWith('.txt')) throw new VisualPackError('NOT_A_FILM', 'This file is not a film.');
      if (gate) {
        await Promise.race([gate, new Promise((_, no) => options?.signal?.addEventListener('abort', () => no(new VisualPackError('STOPPED', 'Stopped.'))))]);
      }
      const storyboard: Storyboard = { version: 1, joinStyle: 'dissolve', films: { film }, clips: Object.fromEntries(scenes.map((scene) => [scene.sceneId, clip(scene.startMs, scene.madeFor ?? '')])) };
      kept.set(projectId, { ...of(projectId), storyboard });
      return of(projectId);
    },
    change: async (projectId, change) => {
      asked.push(['change', projectId, Object.keys(change.clips), change.baseAddress, change.joinStyle]);
      if (change.baseAddress.startsWith('http:')) throw new StoryboardError('address', 'it is an https address');
      kept.set(projectId, { ...of(projectId), baseAddress: change.baseAddress });
      return of(projectId);
    },
    takeClip: async (projectId, source, scene) => {
      asked.push(['takeClip', projectId, source, scene.sceneId, scene.madeFor]);
      return of(projectId);
    },
    layAlong: async (projectId, scenes) => {
      asked.push(['layAlong', projectId, scenes.map(({ sceneId }) => sceneId)]);
      return of(projectId);
    },
    still: async (_projectId, sceneId) => (sceneId === 'scene-1' ? { mime: 'image/webp', bytes: Buffer.from('still') } : null),
    frame: async (projectId, film, atMs) => {
      asked.push(['frame', projectId, film, atMs]);
      return film === 'film' ? { mime: 'image/jpeg', bytes: Buffer.from(`frame ${atMs}`) } : null;
    },
    forget: async (projectId) => {
      kept.delete(projectId);
      return of(projectId);
    },
  };
  let song: { ok: true; projectId: string; parts: readonly SongPart[] } | { ok: false; error: string } = { ok: true, projectId: 'p1', parts };
  const told: SongVisualsProgress[] = [];
  return {
    calls: songVisualsCalls({ service, song: async () => song, tell: (progress) => told.push(progress), ...more }),
    asked, told, kept,
    setSong: (next: typeof song) => (song = next),
    hold: () => {
      let open = () => {};
      gate = new Promise((yes) => (open = yes));
      return open;
    },
  };
}

describe("the Video tab's calls", () => {
  it('a song without pictures: its scenes as rows, each with its place in the song and no clip', async () => {
    const answered = await rig().calls.read();
    expect(answered).toEqual({
      ok: true,
      data: {
        projectId: 'p1', storyboard: EMPTY_STORYBOARD, baseAddress: '', packFolder: '/packs/p1', strayClips: [],
        rows: [
          { sceneId: 'scene-1', name: 'Intro', bars: 4, startMs: 0, lengthMs: 2000, clip: null },
          { sceneId: 'scene-2', name: 'Verse', bars: 4, startMs: 2000, lengthMs: 2000, clip: null },
          { sceneId: 'scene-3', name: 'End', bars: 4, startMs: 4000, lengthMs: 2000, clip: null },
        ],
      },
    });
  });

  it('taking a film fills every row, tells its progress with the project, and the scenes come from the song, not the window', async () => {
    const { calls, asked, told } = rig();
    const answered = await calls.takeFilm('/films/song.mov');
    expect(answered.ok && answered.data.rows.map(({ clip: c }) => c?.inMs)).toEqual([0, 2000, 4000]);
    expect(asked).toEqual([['takeFilm', 'p1', '/films/song.mov', ['scene-1', 'scene-2', 'scene-3']]]);
    expect(told).toEqual([{ projectId: 'p1', what: 'film', done: 0, of: 1 }]);
  });

  it('refuses what is no whole path, and says a refusal of the service in its own words and code', async () => {
    const { calls, asked } = rig();
    for (const bad of [undefined, 7, '', 'song.mov', '-i', './song.mov']) expect(await calls.takeFilm(bad)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(asked).toEqual([]);
    expect(await calls.takeFilm('/films/notes.txt')).toEqual({ ok: false, errorCode: 'NOT_A_FILM', error: 'This file is not a film.' });
    for (const bad of [null, 'x', {}, { joinStyle: 'wipe', clips: {}, baseAddress: '' }, { joinStyle: 'cut', clips: null, baseAddress: '' }, { joinStyle: 'cut', clips: {} }]) {
      expect(await calls.change(bad)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    }
    expect(await calls.change({ joinStyle: 'cut', clips: {}, baseAddress: 'http://x.example' })).toEqual({ ok: false, errorCode: 'STORYBOARD_INVALID', error: 'address: it is an https address' });
  });

  it('a change keeps clips only for scenes the song has now', async () => {
    const { calls, asked } = rig();
    const c = clip(0, 'a');
    await calls.change({ joinStyle: 'cut', baseAddress: 'visuals', clips: { 'scene-1': c, 'scene-9': c, constructor: c } });
    expect(asked).toEqual([['change', 'p1', ['scene-1'], 'visuals', 'cut']]);
  });

  it('after the arrangement changed: a clip shows only on the part it was made for, and the others are named as stray', async () => {
    const { calls, setSong } = rig();
    await calls.takeFilm('/films/song.mov');
    // the first two parts changed places, and the song lost its third scene
    setSong({ ok: true, projectId: 'p1', parts: [{ ...parts[1], sceneId: 'scene-1' }, { ...parts[0], sceneId: 'scene-2' }] });
    const answered = await calls.read();
    expect(answered.ok && answered.data.rows.map(({ clip: c }) => c)).toEqual([null, null]);
    expect(answered.ok && answered.data.strayClips).toEqual(['scene-1', 'scene-2', 'scene-3']);
    setSong({ ok: true, projectId: 'p1', parts: parts.slice(0, 2) });
    const back = await calls.read();
    expect(back.ok && [back.data.rows.map(({ clip: c }) => c?.madeFor), back.data.strayClips]).toEqual([['a', 'b'], ['scene-3']]);
  });

  it('a clip for one scene goes to that scene of the song as it is now; the film is laid along its scenes; a still is an address to show', async () => {
    const { calls, asked } = rig();
    expect((await calls.takeFilm('/films/bridge.mov', 'scene-2')).ok).toBe(true);
    expect(await calls.takeFilm('/films/bridge.mov', 'scene-9')).toEqual({ ok: false, errorCode: 'STORYBOARD_INVALID', error: 'scene: the song has no such scene now' });
    expect((await calls.layAlong()).ok).toBe(true);
    expect(asked).toEqual([['takeClip', 'p1', '/films/bridge.mov', 'scene-2', 'b'], ['layAlong', 'p1', ['scene-1', 'scene-2', 'scene-3']]]);
    expect(await calls.still('scene-1')).toEqual({ ok: true, data: `data:image/webp;base64,${Buffer.from('still').toString('base64')}` });
    expect(await calls.still('scene-2')).toEqual({ ok: true, data: null });
    expect(await calls.still(2)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
  });

  it('the address is asked for the files the song has now; what was found is said, and an address that cannot be asked says why', async () => {
    const seen: [string, readonly string[]][] = [];
    const { calls } = rig({ checkAddresses: async (address, files) => {
      seen.push([address, files]);
      return address.startsWith('https://')
        ? { address, files: files.length, missing: [{ file: files[0], status: 404 }], unshared: [], unreachable: [], words: 'one is not there' }
        : { cannot: 'beside the song' };
    } });
    expect(await calls.checkAddress()).toEqual({ ok: true, data: { ok: false, words: 'beside the song', files: 0, missing: [], unshared: [], unreachable: [] } });
    await calls.change({ baseAddress: 'https://media.example.org/night', joinStyle: 'dissolve', clips: {} });
    const found = await calls.checkAddress();
    expect(found).toMatchObject({ ok: true, data: { ok: false, words: 'one is not there', missing: [{ status: 404 }] } });
    expect(seen.map(([address]) => address)).toEqual(['', 'https://media.example.org/night']);
  });

  it('a frame of the film is an address to show; what names no film or no time is refused before the film is asked', async () => {
    const { calls, asked } = rig();
    expect(await calls.frame('film', 4500)).toEqual({ ok: true, data: `data:image/jpeg;base64,${Buffer.from('frame 4500').toString('base64')}` });
    expect(await calls.frame('other', 0)).toEqual({ ok: true, data: null });
    for (const [film, at] of [[7, 0], ['film', '4500'], ['film', NaN], ['film', -1], ['film', Infinity]]) expect(await calls.frame(film, at)).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(asked).toEqual([['frame', 'p1', 'film', 4500], ['frame', 'p1', 'other', 0]]);
  });

  it('a run can be stopped; Stop with nothing running says so; another project is not stopped', async () => {
    const { calls, hold, setSong, kept } = rig();
    expect(await calls.stop()).toEqual({ ok: true, data: false });
    const open = hold();
    const running = calls.takeFilm('/films/song.mov');
    await new Promise((r) => setImmediate(r));
    setSong({ ok: true, projectId: 'p2', parts });
    expect(await calls.stop()).toEqual({ ok: true, data: false });
    setSong({ ok: true, projectId: 'p1', parts });
    expect(await calls.stop()).toEqual({ ok: true, data: true });
    expect(await running).toEqual({ ok: false, errorCode: 'STOPPED', error: 'Stopped.' });
    expect(kept.has('p1')).toBe(false);
    open();
    expect(await calls.stop()).toEqual({ ok: true, data: false });
  });

  it('no open song: every call says why, in the words it was given', async () => {
    const { calls, setSong } = rig();
    setSong({ ok: false, error: 'The project document is not loaded yet.' });
    const why = { ok: false, errorCode: 'NO_SONG', error: 'The project document is not loaded yet.' };
    expect([await calls.read(), await calls.takeFilm('/films/song.mov'), await calls.forget(), await calls.stop()]).toEqual([why, why, why, why]);
  });

  it('a record that was set aside is said once, by its file name only', () => {
    const view = songVisualsView('p1', { storyboard: EMPTY_STORYBOARD, baseAddress: '', packFolder: '/packs/p1', setAside: '/packs/p1/storyboard.damaged-17.json' }, parts);
    expect(view.note).toBe('The pictures of this song could not be read and were set aside (storyboard.damaged-17.json). The song has no pictures now.');
  });
});
