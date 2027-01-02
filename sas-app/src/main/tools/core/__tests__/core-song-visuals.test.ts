/**
 * The film tools over a stand-in for the calls they share with the Video tab: what an agent is answered and what each
 * tool asks for.
 */
import { EMPTY_STORYBOARD, type Storyboard, type StoryboardClip } from '../../../../shared/sasplay/song-visuals';
import type { SongVisualsChange, SongVisualsReply, SongVisualsView } from '../../../../shared/sasplay/song-visuals-view';
import type { SongVisualsCalls } from '../../../services/visual-pack/song-visuals-calls';

jest.mock('../../../services/visual-pack/song-visuals-calls', () => ({ defaultSongVisualsCalls: jest.fn() }));

import { songVisualsToolHandlers } from '../core-song-visuals';

const film = { fileName: 'night-stage-0a1b2c3d.mp4', sha256: '0a'.repeat(32), bytes: 41_200_000, width: 1280, height: 720, durationMs: 215_730, gopMs: 1000, mime: 'video/mp4' as const, codecs: 'avc1.64001f' };
const clipAt = (inMs: number, more: Partial<StoryboardClip> = {}): StoryboardClip => ({
  film: 'film', inMs, outMs: inMs + 43_146, tailHandleMs: 2000, overflow: 'crossfade-loop', focalPoint: [0.5, 0.5], madeFor: `part-${inMs}`,
  poster: { fileName: `p-${inMs}.webp`, sha256: 'ab'.repeat(32) }, loop: { fileName: `l-${inMs}.mp4`, sha256: 'cd'.repeat(32) }, ...more,
});
const scenes = [['scene-1', 'Early Arrival', 0], ['scene-2', 'Conference Room', 86_292], ['scene-3', 'Bars', 129_438]] as const;
const withFilm: Storyboard = { version: 1, joinStyle: 'dissolve', films: { film }, clips: Object.fromEntries(scenes.slice(0, 2).map(([sceneId, , startMs]) => [sceneId, clipAt(startMs)])) };
const viewOf = (board: Storyboard, more: Partial<SongVisualsView> = {}): SongVisualsView => ({
  projectId: 'p1', storyboard: board, baseAddress: '', packFolder: '/visuals/p1', strayClips: [],
  rows: scenes.map(([sceneId, name, startMs]) => ({ sceneId, name, bars: 16, startMs, lengthMs: 43_146, clip: board.clips[sceneId] ?? null })), ...more,
});
const yes = (view: SongVisualsView): SongVisualsReply => ({ ok: true, data: view });

function rig(now: SongVisualsView = viewOf(withFilm)) {
  const calls: jest.Mocked<SongVisualsCalls> = {
    read: jest.fn(async () => yes(now)),
    takeFilm: jest.fn(async (_source: unknown, _sceneId?: unknown) => yes(viewOf(withFilm))),
    layAlong: jest.fn(async () => yes(now)),
    still: jest.fn(async (_sceneId: unknown) => ({ ok: true as const, data: null })),
    frame: jest.fn(async (_film: unknown, _atMs: unknown) => ({ ok: true as const, data: null })),
    checkAddress: jest.fn(async () => ({ ok: true as const, data: { ok: true, words: '', files: 0, missing: [], unshared: [], unreachable: [] } })),
    change: jest.fn(async (change: unknown) => yes(viewOf(withFilm, { baseAddress: (change as SongVisualsChange).baseAddress }))),
    forget: jest.fn(async () => yes(viewOf(EMPTY_STORYBOARD))),
    stop: jest.fn(async () => ({ ok: true as const, data: false })),
  };
  return { calls, tools: songVisualsToolHandlers(async () => calls) };
}

describe('the film tools', () => {
  it('song_visuals_get answers the facts of the film and of every scene, and says what is still to do', async () => {
    const { tools } = rig();
    expect(await tools.song_visuals_get({})).toEqual({
      success: true, action: 'song_visuals_get',
      message: "2 of the song's 3 scenes have a clip. Say with song_visuals_update where the files will stand (baseAddress): until then the song goes out without its pictures.",
      changes: {
        film: { fileName: 'night-stage-0a1b2c3d.mp4', width: 1280, height: 720, durationMs: 215_730, bytes: 41_200_000 },
        joinStyle: 'dissolve', baseAddress: '', packFolder: '/visuals/p1', files: 5, strayClips: [],
        scenes: [
          { sceneId: 'scene-1', name: 'Early Arrival', bars: 16, startMs: 0, lengthMs: 43_146, clip: { film: 'film', inMs: 0, outMs: 43_146, overflow: 'crossfade-loop', ownClip: false } },
          { sceneId: 'scene-2', name: 'Conference Room', bars: 16, startMs: 86_292, lengthMs: 43_146, clip: { film: 'film', inMs: 86_292, outMs: 129_438, overflow: 'crossfade-loop', ownClip: false } },
          { sceneId: 'scene-3', name: 'Bars', bars: 16, startMs: 129_438, lengthMs: 43_146, clip: null },
        ],
      },
    });
    const none = await rig(viewOf(EMPTY_STORYBOARD)).tools.song_visuals_get({});
    expect([none.message, (none.changes as { film: unknown }).film]).toEqual(['The song has no film: it shows its glyphs.', null]);
  });

  it('song_visuals_check_address says in words what asking the address found, with the files by name', async () => {
    const { calls, tools } = rig();
    calls.checkAddress.mockResolvedValueOnce({ ok: true, data: { ok: false, words: '1 file of 5 is not there (the server says 404): a.webp.', files: 5, missing: [{ file: 'a.webp', status: 404 }], unshared: ['b.mp4'], unreachable: [] } });
    expect(await tools.song_visuals_check_address({})).toEqual({
      success: true, action: 'song_visuals_check_address', message: '1 file of 5 is not there (the server says 404): a.webp.',
      changes: { ok: false, baseAddress: '', files: 5, missing: [{ file: 'a.webp', status: 404 }], unshared: ['b.mp4'], unreachable: [] },
    });
    calls.checkAddress.mockResolvedValueOnce({ ok: false, errorCode: 'NO_SONG', error: 'No project is open.' } as never);
    expect(await tools.song_visuals_check_address({})).toEqual({ success: false, action: 'song_visuals_check_address', error: 'NO_SONG', message: 'No project is open.' });
  });

  it('song_visuals_set_film passes the path, and the scene when one is named; a refusal keeps its code and words', async () => {
    const { calls, tools } = rig();
    expect((await tools.song_visuals_set_film({ path: '/films/night.mov' })).success).toBe(true);
    await tools.song_visuals_set_film({ path: '/films/bridge.mov', sceneId: 'scene-2' });
    expect(calls.takeFilm.mock.calls).toEqual([['/films/night.mov', undefined], ['/films/bridge.mov', 'scene-2']]);
    for (const bad of [{}, { path: '' }, { path: 7 }, { path: '/a.mov', sceneId: 2 }]) expect(await tools.song_visuals_set_film(bad)).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(calls.takeFilm).toHaveBeenCalledTimes(2);
    calls.takeFilm.mockResolvedValueOnce({ ok: false, errorCode: 'NOT_A_FILM', error: 'This file is not a film.' });
    expect(await tools.song_visuals_set_film({ path: '/films/notes.txt' })).toEqual({ success: false, action: 'song_visuals_set_film', error: 'NOT_A_FILM', message: 'This file is not a film.' });
  });

  it('song_visuals_update changes what is named and keeps the rest', async () => {
    const { calls, tools } = rig(viewOf(withFilm, { baseAddress: 'visuals' }));
    const kept = await tools.song_visuals_update({ baseAddress: 'https://media.example.org/night' });
    expect(kept.message).toBe('Kept. Put the files of /visuals/p1 at https://media.example.org/night before the song is published.');
    const first = calls.change.mock.calls[0][0] as SongVisualsChange;
    expect([first.baseAddress, first.joinStyle, Object.keys(first.clips)]).toEqual(['https://media.example.org/night', 'dissolve', ['scene-1', 'scene-2']]);
    expect(first.clips['scene-2']).toEqual({ film: 'film', inMs: 86_292, outMs: 129_438, tailHandleMs: 2000, overflow: 'crossfade-loop', focalPoint: [0.5, 0.5] });

    await tools.song_visuals_update({ joinStyle: 'cut', clips: { 'scene-2': { outMs: 215_000 }, 'scene-1': { overflow: 'fit-rate' } } });
    const second = calls.change.mock.calls[1][0] as SongVisualsChange;
    expect([second.baseAddress, second.joinStyle]).toEqual(['visuals', 'cut']);
    // an end that moved takes the tail the film still has; one that did not keeps its own
    expect(second.clips['scene-2']).toMatchObject({ inMs: 86_292, outMs: 215_000, tailHandleMs: 730 });
    expect(second.clips['scene-1']).toMatchObject({ inMs: 0, outMs: 43_146, tailHandleMs: 2000, overflow: 'fit-rate' });
    expect(calls.layAlong).not.toHaveBeenCalled();
  });

  it('song_visuals_update lays the film along the song again, alone or before a change; what cannot be is refused before anything is asked', async () => {
    const { calls, tools } = rig();
    expect((await tools.song_visuals_update({ layAlong: true })).message).toMatch(/^The film lies along the song again: 2 of its 3 scenes have a clip\./);
    expect([calls.layAlong.mock.calls.length, calls.change.mock.calls.length]).toEqual([1, 0]);
    await tools.song_visuals_update({ layAlong: true, baseAddress: 'visuals' });
    expect([calls.layAlong.mock.calls.length, calls.change.mock.calls.length, calls.read.mock.calls.length]).toEqual([2, 1, 0]);

    for (const bad of [{}, { layAlong: false }, { baseAddress: 7 }, { joinStyle: 'wipe' }, { clips: [] }, { clips: 'all' }, { layAlong: 'yes' }]) {
      expect(await tools.song_visuals_update(bad)).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    }
    expect([calls.layAlong.mock.calls.length, calls.change.mock.calls.length, calls.read.mock.calls.length]).toEqual([2, 1, 0]);
    // read first, then refused: a scene without a clip, a time that is no number, an unknown way to fill
    for (const bad of [{ clips: { 'scene-3': { inMs: 0 } } }, { clips: { 'scene-9': {} } }, { clips: { 'scene-1': { inMs: '0' } } }, { clips: { 'scene-1': { overflow: 'stretch' } } }]) {
      expect(await tools.song_visuals_update(bad)).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    }
    expect(calls.change).toHaveBeenCalledTimes(1);
    calls.layAlong.mockResolvedValueOnce({ ok: false, errorCode: 'STORYBOARD_INVALID', error: 'song: it has no film of its own yet: choose one first' });
    expect(await tools.song_visuals_update({ layAlong: true, baseAddress: 'x' })).toMatchObject({ success: false, error: 'STORYBOARD_INVALID' });
    expect(calls.change).toHaveBeenCalledTimes(1);
  });

  it('song_visuals_clear takes the pictures away and says that the given films stay', async () => {
    const { calls, tools } = rig();
    const gone = await tools.song_visuals_clear({});
    expect(calls.forget).toHaveBeenCalledTimes(1);
    expect([gone.success, gone.message, (gone.changes as { film: unknown; files: number }).film, (gone.changes as { files: number }).files]).toEqual([
      true, 'The song has no pictures now: it shows its glyphs. The film files you gave were not touched.', null, 0,
    ]);
  });
});
