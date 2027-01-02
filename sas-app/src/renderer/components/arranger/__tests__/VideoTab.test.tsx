/**
 * @jest-environment jsdom
 *
 * The Video tab over a stand-in for the desktop app's calls: what an artist reads and what each control asks for.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import { EMPTY_STORYBOARD, type Storyboard, type StoryboardClip } from '../../../../shared/sasplay/song-visuals';
import type { SongVisualsAddressCheck, SongVisualsProgress, SongVisualsReply, SongVisualsRow, SongVisualsView } from '../../../../shared/sasplay/song-visuals-view';
import { clock, fromClock, VideoTab, type SongVisualsApi } from '../VideoTab';

const film = { fileName: 'my-film-0a1b2c3d.mp4', sha256: '0a'.repeat(32), bytes: 41_200_000, width: 1280, height: 720, durationMs: 215_730, gopMs: 1000, mime: 'video/mp4' as const, codecs: 'avc1.64001f' };
const clipAt = (inMs: number, more: Partial<StoryboardClip> = {}): StoryboardClip => ({
  film: 'film', inMs, outMs: inMs + 43_146, tailHandleMs: 2000, overflow: 'crossfade-loop', focalPoint: [0.5, 0.5], madeFor: `part-${inMs}`,
  poster: { fileName: `p-${inMs}.webp`, sha256: String(inMs).padStart(64, '0') }, loop: { fileName: `l-${inMs}.mp4`, sha256: 'cd'.repeat(32) }, ...more,
});
const scenes = [['scene-1', 'Early Arrival', 0], ['scene-2', 'Conference Room', 86_292], ['scene-3', 'Bars', 129_438]] as const;
const rowsOf = (board: Storyboard): SongVisualsRow[] => scenes.map(([sceneId, name, startMs]) => ({ sceneId, name, bars: 16, startMs, lengthMs: 43_146, clip: board.clips[sceneId] ?? null }));
const viewOf = (board: Storyboard, more: Partial<SongVisualsView> = {}): SongVisualsView => ({ projectId: 'p1', storyboard: board, baseAddress: '', packFolder: '/visuals/p1', rows: rowsOf(board), strayClips: [], ...more });
const withFilm: Storyboard = { version: 1, joinStyle: 'dissolve', films: { film }, clips: Object.fromEntries(scenes.map(([sceneId, , startMs]) => [sceneId, clipAt(startMs)])) };
const yes = (view: SongVisualsView): SongVisualsReply => ({ ok: true, data: view });

function rig(first: SongVisualsView) {
  let tell: (progress: SongVisualsProgress) => void = () => undefined;
  const api: jest.Mocked<SongVisualsApi> = {
    read: jest.fn(async () => yes(first)),
    chooseFilm: jest.fn(async () => ({ ok: true as const, data: '/films/My Film.mov' })),
    takeFilm: jest.fn(async (_source: string, _sceneId?: string) => yes(viewOf(withFilm))),
    layAlong: jest.fn(async () => yes(viewOf(withFilm))),
    still: jest.fn(async (sceneId: string) => ({ ok: true as const, data: `data:image/webp;base64,${sceneId}` })),
    checkAddress: jest.fn(async (): Promise<SongVisualsReply<SongVisualsAddressCheck>> => ({ ok: true, data: { ok: true, words: 'All 7 files are there, and the music site may show them.', files: 7, missing: [], unshared: [], unreachable: [] } })),
    frame: jest.fn(async (film: string, atMs: number) => ({ ok: true as const, data: `data:image/jpeg;base64,${film}-${atMs}` })),
    change: jest.fn(async (change) => yes(viewOf({ ...withFilm, joinStyle: change.joinStyle, clips: { ...withFilm.clips, ...(change.clips as Record<string, StoryboardClip>) } }, { baseAddress: change.baseAddress }))),
    forget: jest.fn(async () => yes(viewOf(EMPTY_STORYBOARD))),
    stop: jest.fn(async () => ({ ok: true as const, data: true })),
    revealFolder: jest.fn(async () => ({ ok: true as const, data: '/visuals/p1' })),
    pathOfFile: jest.fn((file: File) => (file.name === 'from-a-page.mp4' ? '' : `/dropped/${file.name}`)),
    onProgress: jest.fn((callback) => {
      tell = callback;
      return () => undefined;
    }),
  };
  return { api, progress: (p: SongVisualsProgress) => act(() => tell(p)) };
}

describe('times as an artist writes them', () => {
  it('reads and writes minutes, seconds and tenths', () => {
    expect([clock(0), clock(43_146), clock(215_730), clock(59_960)]).toEqual(['0:00.0', '0:43.1', '3:35.7', '1:00.0']);
    expect([fromClock('1:26.3'), fromClock('86.3'), fromClock('86,25'), fromClock(' 0:05 '), fromClock('7')]).toEqual([86_300, 86_300, 86_250, 5000, 7000]);
    expect([fromClock(''), fromClock('1:75'), fromClock('-3'), fromClock('soon'), fromClock('1:2:3')]).toEqual([null, null, null, null, null]);
  });
});

describe('the Video tab', () => {
  it('a song without a film: says what a film does, lists the scenes, and takes the chosen film', async () => {
    const { api } = rig(viewOf(EMPTY_STORYBOARD));
    render(<VideoTab api={api} />);
    expect((await screen.findByTestId('video-empty')).textContent).toMatch(/This song has no film\. Choose one that was cut to the whole song/);
    expect(screen.getAllByTestId(/^video-none-/)).toHaveLength(3);
    expect(screen.queryByTestId('video-address')).toBeNull();
    expect(screen.queryByTestId('video-forget')).toBeNull();

    fireEvent.click(screen.getByTestId('video-choose'));
    expect((await screen.findByTestId('video-film')).textContent).toBe('my-film-0a1b2c3d.mp4 · 1280 × 720 · 3:35.7 · 41 MB');
    expect(api.takeFilm).toHaveBeenCalledWith('/films/My Film.mov', undefined);
    expect((screen.getByTestId('video-from-scene-2') as HTMLInputElement).value).toBe('1:26.3');
    expect((screen.getByTestId('video-to-scene-2') as HTMLInputElement).value).toBe('2:09.4');
    expect(screen.getByTestId('video-reveal').textContent).toBe('Show the 7 files');
    expect(screen.getByTestId('video-address-help').textContent).toMatch(/^Until you say where the files will stand, the song is exported and published without its pictures\./);
    await waitFor(() => expect((screen.getByTestId('video-still-scene-3') as HTMLImageElement).src).toBe('data:image/webp;base64,scene-3'));
  });

  it('choosing nothing asks for nothing; a refusal is said in its own words; Stop asks to stop and says nothing more', async () => {
    const { api, progress } = rig(viewOf(EMPTY_STORYBOARD));
    render(<VideoTab api={api} />);
    await screen.findByTestId('video-empty');
    api.chooseFilm.mockResolvedValueOnce({ ok: true, data: null });
    fireEvent.click(screen.getByTestId('video-choose'));
    await waitFor(() => expect(api.chooseFilm).toHaveBeenCalledTimes(1));
    expect(api.takeFilm).not.toHaveBeenCalled();

    api.takeFilm.mockResolvedValueOnce({ ok: false, errorCode: 'NOT_A_FILM', error: 'This file is not a film.' });
    fireEvent.click(screen.getByTestId('video-choose'));
    expect((await screen.findByTestId('video-error')).textContent).toBe('This file is not a film.');

    let stopped: (reply: SongVisualsReply) => void = () => undefined;
    api.takeFilm.mockReturnValueOnce(new Promise((answer) => (stopped = answer)));
    fireEvent.click(screen.getByTestId('video-choose'));
    expect((await screen.findByTestId('video-busy')).textContent).toMatch(/^Making the film ready…/);
    expect((screen.getByTestId('video-choose') as HTMLButtonElement).disabled).toBe(true);
    progress({ projectId: 'p1', what: 'pictures', done: 2, of: 3 });
    expect(screen.getByTestId('video-busy').textContent).toMatch(/^Cutting the stills and loops: 2 of 3…/);
    fireEvent.click(screen.getByTestId('video-stop'));
    expect(api.stop).toHaveBeenCalledTimes(1);
    await act(async () => stopped({ ok: false, errorCode: 'STOPPED', error: 'Stopped.' }));
    expect(screen.queryByTestId('video-busy')).toBeNull();
    expect(screen.queryByTestId('video-error')).toBeNull();
  });

  it('a clip is moved by writing its times; all clips are sent, the moved one with the tail the film still has', async () => {
    const { api } = rig(viewOf(withFilm, { baseAddress: 'visuals' }));
    render(<VideoTab api={api} />);
    const to = (await screen.findByTestId('video-to-scene-3')) as HTMLInputElement;
    fireEvent.change(screen.getByTestId('video-from-scene-3'), { target: { value: '2:50' } });
    // going from one time to the other of the same clip is not yet a change; to another row's it would be
    fireEvent.blur(screen.getByTestId('video-from-scene-3'), { relatedTarget: to });
    expect(api.change).not.toHaveBeenCalled();
    fireEvent.change(to, { target: { value: '3:35' } });
    fireEvent.blur(to, { relatedTarget: screen.getByTestId('video-from-scene-1') });
    await waitFor(() => expect(api.change).toHaveBeenCalledTimes(1));
    const sent = api.change.mock.calls[0][0];
    expect([sent.joinStyle, sent.baseAddress, Object.keys(sent.clips)]).toEqual(['dissolve', 'visuals', ['scene-1', 'scene-2', 'scene-3']]);
    expect(sent.clips['scene-3']).toEqual({ film: 'film', inMs: 170_000, outMs: 215_000, tailHandleMs: 730, overflow: 'crossfade-loop', focalPoint: [0.5, 0.5] });
    // only one end rewritten: the other keeps its exact millisecond
    fireEvent.change(screen.getByTestId('video-to-scene-2'), { target: { value: '2:00' } });
    fireEvent.blur(screen.getByTestId('video-to-scene-2'));
    await waitFor(() => expect(api.change).toHaveBeenCalledTimes(2));
    expect(api.change.mock.calls[1][0].clips['scene-2']).toMatchObject({ inMs: 86_292, outMs: 120_000 });
    expect(sent.clips['scene-1']).toEqual({ film: 'film', inMs: 0, outMs: 43_146, tailHandleMs: 2000, overflow: 'crossfade-loop', focalPoint: [0.5, 0.5] });
  });

  it('while a time is written the frame of the film at that time is shown, and the still comes back when the row is left', async () => {
    const { api } = rig(viewOf(withFilm));
    render(<VideoTab api={api} />);
    const from = (await screen.findByTestId('video-from-scene-2')) as HTMLInputElement;
    expect(screen.queryByTestId('video-look-scene-2')).toBeNull();
    fireEvent.focus(from);
    const frame = async (): Promise<string> => ((await screen.findByTestId('video-look-frame-scene-2')) as HTMLImageElement).src;
    await waitFor(async () => expect(await frame()).toBe('data:image/jpeg;base64,film-86292'));
    expect(screen.getByTestId('video-look-scene-2').textContent).toBe('begins with 1:26.3');
    expect(screen.queryByTestId('video-still-scene-2')).toBeNull();
    // letter by letter: only the time that stands is asked for
    for (const value of ['1', '1:', '1:3', '1:30']) fireEvent.change(from, { target: { value } });
    await waitFor(async () => expect(await frame()).toBe('data:image/jpeg;base64,film-90000'));
    expect(api.frame.mock.calls.map(([, at]) => at)).toEqual([86_292, 90_000]);
    // a time past the film, or none, keeps the last frame
    fireEvent.change(from, { target: { value: '9:99:99' } });
    fireEvent.change(from, { target: { value: '59:00' } });
    expect(screen.getByTestId('video-look-scene-2').textContent).toBe('begins with 1:30.0');
    // the other end of the same clip
    const to = screen.getByTestId('video-to-scene-2');
    fireEvent.change(from, { target: { value: '1:30' } });
    fireEvent.blur(from, { relatedTarget: to });
    fireEvent.focus(to);
    await waitFor(async () => expect(await frame()).toBe('data:image/jpeg;base64,film-129438'));
    expect(screen.getByTestId('video-look-scene-2').getAttribute('data-look')).toBe('to');
    fireEvent.blur(to);
    await waitFor(() => expect(screen.queryByTestId('video-look-scene-2')).toBeNull());
    await waitFor(() => expect(api.change).toHaveBeenCalledTimes(1));
    expect(api.change.mock.calls[0][0].clips['scene-2']).toMatchObject({ inMs: 90_000, outMs: 129_438 });
  });

  it('a click on a scene\'s still shows the whole frame, and a click in it says where the middle of the picture is', async () => {
    const { api } = rig(viewOf(withFilm, { baseAddress: 'visuals' }));
    render(<VideoTab api={api} />);
    fireEvent.click(await screen.findByTestId('video-middle-scene-1'));
    const frame = (await screen.findByTestId('video-look-frame-scene-1')) as HTMLImageElement;
    // the frame the still is of: a quarter of a second into the clip
    expect([frame.src, screen.getByTestId('video-look-scene-1').textContent]).toEqual(['data:image/jpeg;base64,film-250', 'click the middle of the picture']);
    expect(screen.getByTestId('video-middle-mark-scene-1').style.left).toBe('50%');
    frame.getBoundingClientRect = () => ({ left: 100, top: 40, width: 192, height: 108, right: 292, bottom: 148, x: 100, y: 40, toJSON: () => ({}) });
    fireEvent.click(frame, { clientX: 100 + 48, clientY: 40 + 81 });
    await waitFor(() => expect(api.change).toHaveBeenCalledTimes(1));
    const sent = api.change.mock.calls[0][0];
    expect(sent.clips['scene-1']).toEqual({ film: 'film', inMs: 0, outMs: 43_146, tailHandleMs: 2000, overflow: 'crossfade-loop', focalPoint: [0.25, 0.75] });
    expect(sent.clips['scene-2'].focalPoint).toEqual([0.5, 0.5]);
    await waitFor(() => expect(screen.queryByTestId('video-look-scene-1')).toBeNull());

    // Escape leaves it as it was; a click outside the picture's box is held at its edge
    fireEvent.click(screen.getByTestId('video-middle-scene-2'));
    await screen.findByTestId('video-look-frame-scene-2');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('video-look-scene-2')).toBeNull());
    expect(api.change).toHaveBeenCalledTimes(1);
  });

  it('an https address can be asked whether the files are there; a folder beside the song cannot, and an answer is of the address it was asked of', async () => {
    const beside = rig(viewOf(withFilm, { baseAddress: 'visuals' }));
    const { unmount } = render(<VideoTab api={beside.api} />);
    await screen.findByTestId('video-address');
    expect(screen.queryByTestId('video-check-address')).toBeNull();
    unmount();

    const { api } = rig(viewOf(withFilm, { baseAddress: 'https://media.example.org/night' }));
    render(<VideoTab api={api} />);
    fireEvent.click(await screen.findByTestId('video-check-address'));
    const said = await screen.findByTestId('video-address-check');
    expect([said.textContent, said.getAttribute('data-ok')]).toEqual(['All 7 files are there, and the music site may show them.', 'true']);
    api.checkAddress.mockResolvedValueOnce({ ok: true, data: { ok: false, words: '1 file of 7 is not there (the server says 404): a.webp.', files: 7, missing: [{ file: 'a.webp', status: 404 }], unshared: [], unreachable: [] } });
    fireEvent.click(screen.getByTestId('video-check-address'));
    await waitFor(() => expect(screen.getByTestId('video-address-check').getAttribute('data-ok')).toBe('false'));
    expect(screen.getByTestId('video-address-check').textContent).toBe('1 file of 7 is not there (the server says 404): a.webp.');
    // while another address is being written it cannot be asked: the song still has the old one
    fireEvent.change(screen.getByTestId('video-address'), { target: { value: 'https://media.example.org/day' } });
    expect((screen.getByTestId('video-check-address') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.blur(screen.getByTestId('video-address'));
    // and what was said of the old address goes with it
    await waitFor(() => expect(screen.queryByTestId('video-address-check')).toBeNull());
    expect(api.checkAddress).toHaveBeenCalledTimes(2);
  });

  it('a time that cannot be is said beside the row and nothing is sent; the same times send nothing', async () => {
    const { api } = rig(viewOf(withFilm));
    render(<VideoTab api={api} />);
    const to = (await screen.findByTestId('video-to-scene-1')) as HTMLInputElement;
    const row = screen.getByTestId('video-row-scene-1');
    for (const [value, words] of [['4:00', 'The film ends at 3:35.7.'], ['soon', 'Write a time as 1:26.5 or as seconds.'], ['0:00', 'A clip ends after it starts.']] as const) {
      fireEvent.change(to, { target: { value } });
      fireEvent.blur(to);
      expect(row.querySelector('[role=alert]')!.textContent).toBe(words);
    }
    fireEvent.change(to, { target: { value: '0:43.1' } });
    fireEvent.blur(to);
    // and looking at a field does not move a clip by the part of a tenth the tab does not show
    fireEvent.focus(screen.getByTestId('video-from-scene-2'));
    fireEvent.blur(screen.getByTestId('video-from-scene-2'));
    expect(row.querySelector('[role=alert]')).toBeNull();
    expect(api.change).not.toHaveBeenCalled();
  });

  it('the address, the join and how a clip fills a longer scene are each one change', async () => {
    const { api } = rig(viewOf(withFilm));
    render(<VideoTab api={api} />);
    const address = (await screen.findByTestId('video-address')) as HTMLInputElement;
    fireEvent.change(address, { target: { value: ' https://media.example.org/films ' } });
    fireEvent.blur(address);
    await waitFor(() => expect(api.change).toHaveBeenCalledTimes(1));
    expect(api.change.mock.calls[0][0].baseAddress).toBe('https://media.example.org/films');
    expect((await screen.findByTestId('video-address-help')).textContent).toMatch(/^Put the files at this address before you publish the song\./);
    fireEvent.blur(screen.getByTestId('video-address'));
    expect(api.change).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByTestId('video-join'), { target: { value: 'cut' } });
    await waitFor(() => expect(api.change).toHaveBeenCalledTimes(2));
    expect(api.change.mock.calls[1][0]).toMatchObject({ joinStyle: 'cut', baseAddress: 'https://media.example.org/films' });

    await waitFor(() => expect((screen.getByTestId('video-overflow-scene-2') as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(screen.getByTestId('video-overflow-scene-2'), { target: { value: 'fit-rate' } });
    await waitFor(() => expect(api.change).toHaveBeenCalledTimes(3));
    expect(api.change.mock.calls[2][0].clips['scene-2'].overflow).toBe('fit-rate');
  });

  it('a scene can have a clip of its own; stray clips are said with what to do; the pictures can be taken away', async () => {
    const own: Storyboard = { ...withFilm, films: { film, 'clip-scene-2': { ...film, fileName: 'bridge-11223344.mp4', durationMs: 50_000 } }, clips: { ...withFilm.clips, 'scene-2': clipAt(0, { film: 'clip-scene-2' }) } };
    const { api } = rig(viewOf(withFilm, { strayClips: ['scene-4', 'scene-5'] }));
    api.takeFilm.mockResolvedValueOnce(yes(viewOf(own)));
    render(<VideoTab api={api} />);
    expect((await screen.findByTestId('video-stray')).textContent).toBe(
      '2 clips belong to a part of the song that moved or is gone, and are left out of the song. Lay the film along the song again to fit it to the song as it is now.',
    );
    fireEvent.click(screen.getByTestId('video-lay-along'));
    await waitFor(() => expect(api.layAlong).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('video-stray')).toBeNull());

    fireEvent.click(screen.getByTestId('video-own-clip-scene-2'));
    expect((await screen.findByTestId('video-own-scene-2')).textContent).toBe('a clip of its own');
    expect(api.takeFilm).toHaveBeenCalledWith('/films/My Film.mov', 'scene-2');
    expect(screen.getByTestId('video-own-clip-scene-2').textContent).toBe('Another clip…');
    expect(screen.getByTestId('video-reveal').textContent).toBe('Show the 8 files');

    fireEvent.click(screen.getByTestId('video-forget'));
    expect((await screen.findByTestId('video-empty')).textContent).toMatch(/no film/);
    fireEvent.click(screen.getByTestId('video-choose'));
    await screen.findByTestId('video-reveal');
    fireEvent.click(screen.getByTestId('video-reveal'));
    await waitFor(() => expect(api.revealFolder).toHaveBeenCalledTimes(1));
  });

  it('a film dropped on the card is the song\'s film, one dropped on a row is that scene\'s own clip; what is no file of the disk is said', async () => {
    const { api } = rig(viewOf(withFilm));
    render(<VideoTab api={api} />);
    const card = await screen.findByTestId('video-card');
    const over = (file: File) => ({ dataTransfer: { files: [file], types: ['Files'] } });
    const film1 = new File(['x'], 'Night.mov');

    fireEvent.dragOver(card, over(film1));
    expect(card.getAttribute('data-drop-over')).toBe('true');
    fireEvent.dragLeave(card);
    expect(card.getAttribute('data-drop-over')).toBeNull();
    // text dragged over the tab is not a film
    fireEvent.dragOver(card, { dataTransfer: { files: [], types: ['text/plain'] } });
    expect(card.getAttribute('data-drop-over')).toBeNull();

    fireEvent.drop(card, over(film1));
    await waitFor(() => expect(api.takeFilm).toHaveBeenCalledWith('/dropped/Night.mov', undefined));
    await waitFor(() => expect(screen.queryByTestId('video-busy')).toBeNull());

    fireEvent.drop(screen.getByTestId('video-row-scene-2'), over(new File(['x'], 'Bridge.mov')));
    await waitFor(() => expect(api.takeFilm).toHaveBeenLastCalledWith('/dropped/Bridge.mov', 'scene-2'));
    expect(api.takeFilm).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByTestId('video-busy')).toBeNull());

    fireEvent.drop(card, over(new File(['x'], 'from-a-page.mp4')));
    expect((await screen.findByTestId('video-error')).textContent).toBe('That is not a file of this computer. Drop a video file from a folder.');
    expect(api.takeFilm).toHaveBeenCalledTimes(2);
  });

  it('no open song: the reason is shown, and the tab reads again when the arrangement changes', async () => {
    const { api } = rig(viewOf(withFilm));
    api.read.mockResolvedValueOnce({ ok: false, errorCode: 'NO_SONG', error: 'The project document is not loaded yet.' });
    const { rerender } = render(<VideoTab api={api} refreshKey="a" />);
    await waitFor(() => expect(screen.getByTestId('video-tab').textContent).toBe('The project document is not loaded yet.'));
    rerender(<VideoTab api={api} refreshKey="b" />);
    await screen.findByTestId('video-film');
    expect(api.read).toHaveBeenCalledTimes(2);
  });
});
