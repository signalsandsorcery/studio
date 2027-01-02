/**
 * The service behind the window, with the ffmpeg that comes with the app on a film this test makes. It skips where no
 * ffmpeg is staged (`node scripts/stage-ffmpeg.js`).
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { EMPTY_STORYBOARD } from '../../../../shared/sasplay/song-visuals';
import { getNativeBinaryArchDir } from '../../../../shared/paths';
import { ffmpegPath } from '../../ffmpeg-compress';
import { visualsForExport } from '../export-visuals';
import { storyboardStoreIn } from '../storyboard-store';
import { packFiles, visualPackTools } from '../visual-pack';
import { visualsService, type VisualsChange } from '../visuals-service';

const BINARY = ffmpegPath({
  isPackaged: false, resourcesPath: '', projectRoot: path.resolve(__dirname, '..', '..', '..', '..', '..'), archDir: getNativeBinaryArchDir(), platform: process.platform,
});
const withFfmpeg = fs.existsSync(BINARY) ? describe : describe.skip;

withFfmpeg('giving a song a film', () => {
  jest.setTimeout(180_000);
  let work = '';
  let source = '';
  const scenes = [{ sceneId: 'scene-1', startMs: 0, lengthMs: 2000, madeFor: 'part-a' }, { sceneId: 'scene-2', startMs: 2000, lengthMs: 2000, madeFor: 'part-b' }, { sceneId: 'scene-3', startMs: 4000, lengthMs: 2000, madeFor: 'part-c' }];
  const service = () => visualsService({ store: storyboardStoreIn(path.join(work, 'visuals')), tools: () => visualPackTools(BINARY) });
  const film = (name: string, seconds: number, picture = 'testsrc2') => {
    const file = path.join(work, name);
    execFileSync(BINARY, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `${picture}=size=640x360:rate=24:duration=${seconds}`, '-c:v', 'mpeg4', '-q:v', '5', file]);
    return file;
  };
  const asChange = (kept: { storyboard: typeof EMPTY_STORYBOARD; baseAddress: string }): VisualsChange => ({ joinStyle: kept.storyboard.joinStyle, clips: kept.storyboard.clips, baseAddress: kept.baseAddress });

  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'visuals-service-'));
    source = film('My Film.mov', 7);
  });
  afterEach(() => fs.rmSync(work, { recursive: true, force: true }));

  it('takes a film: every part of the song gets its stretch, a still and a loop, and the folder holds exactly those files', async () => {
    const steps: string[] = [];
    const made = await service().takeFilm('p1', source, scenes, { onProgress: ({ what, done, of }) => steps.push(`${what} ${done}/${of}`) });
    expect(Object.keys(made.storyboard.clips)).toEqual(['scene-1', 'scene-2', 'scene-3']);
    expect(made.storyboard.clips['scene-2']).toMatchObject({ film: 'film', inMs: 2000, outMs: 4000, tailHandleMs: 2000 });
    expect(made.storyboard.clips['scene-3'].tailHandleMs).toBeLessThanOrEqual(1100);
    expect(made.baseAddress).toBe('');
    expect(fs.readdirSync(made.packFolder).sort()).toEqual([...packFiles(made.storyboard), 'storyboard.json'].sort());
    expect(packFiles(made.storyboard)).toHaveLength(7);
    expect(steps).toEqual(['film 0/1', 'film 1/1', 'pictures 1/3', 'pictures 2/3', 'pictures 3/3']);
    // and a second window reads the same
    expect(await service().read('p1')).toEqual(made);
  });

  it('a change keeps the pictures of clips that stayed and cuts new ones for the clip that moved; old files go', async () => {
    const first = await service().takeFilm('p1', source, scenes);
    const moved = asChange(first);
    const changed = await service().change('p1', {
      ...moved, baseAddress: 'https://media.example.org/films/', joinStyle: 'cut',
      clips: { ...moved.clips, 'scene-2': { ...moved.clips['scene-2'], inMs: 2500, outMs: 4500, focalPoint: [0.2, 0.5] } },
    });
    expect(changed.baseAddress).toBe('https://media.example.org/films');
    expect(changed.storyboard.joinStyle).toBe('cut');
    expect(changed.storyboard.clips['scene-1'].poster).toEqual(first.storyboard.clips['scene-1'].poster);
    expect(changed.storyboard.clips['scene-3'].loop).toEqual(first.storyboard.clips['scene-3'].loop);
    expect(changed.storyboard.clips['scene-2'].loop).not.toEqual(first.storyboard.clips['scene-2'].loop);
    expect(fs.readdirSync(changed.packFolder).sort()).toEqual([...packFiles(changed.storyboard), 'storyboard.json'].sort());
    // an export now takes them
    const taken = await visualsForExport(storyboardStoreIn(path.join(work, 'visuals')), 'p1', ['part-a', 'part-b', 'part-c']);
    expect(Object.keys(taken.visuals!.scenes)).toEqual(['scene-1', 'scene-2', 'scene-3']);
    expect(taken.pack!.files).toEqual(packFiles(changed.storyboard));
    expect(JSON.stringify(taken.visuals)).not.toContain('madeFor');
    // the window cannot move a clip to another part of the song: what it was made for is kept
    expect(changed.storyboard.clips['scene-2'].madeFor).toBe('part-b');
    // the parts changed places in the arrangement: each clip goes only where its part still stands
    const swapped = await visualsForExport(storyboardStoreIn(path.join(work, 'visuals')), 'p1', ['part-b', 'part-a', 'part-c']);
    expect(Object.keys(swapped.visuals!.scenes)).toEqual(['scene-3']);
    expect(swapped.notes[0]).toMatch(/^The arrangement has changed since the storyboard was made: 2 of its 3 clips/);
  });

  it('a window cannot name a file or a film\'s facts, and a faulty change leaves everything as it was', async () => {
    const first = await service().takeFilm('p1', source, scenes);
    const forged = asChange(first) as unknown as { clips: Record<string, Record<string, unknown>> };
    const sent = { ...asChange(first), clips: { ...forged.clips, 'scene-1': { ...forged.clips['scene-1'], poster: { fileName: '../../outside.webp', sha256: 'ab'.repeat(32) }, loop: undefined } } };
    const kept = await service().change('p1', sent as unknown as VisualsChange);
    expect(kept.storyboard.clips['scene-1'].poster!.fileName).toMatch(/^scene-1-poster-[0-9a-f]{8}\./);
    expect(kept.storyboard.films).toEqual(first.storyboard.films);

    const past = { ...asChange(kept), clips: { ...kept.storyboard.clips, 'scene-3': { ...kept.storyboard.clips['scene-3'], outMs: 999_999 } } };
    await expect(service().change('p1', past)).rejects.toThrow(/past the film's end/);
    const elsewhere = { ...asChange(kept), clips: { ...kept.storyboard.clips, 'scene-3': { ...kept.storyboard.clips['scene-3'], film: 'another' } } };
    await expect(service().change('p1', elsewhere)).rejects.toThrow(/not one of the song's films/);
    await expect(service().change('p1', { ...asChange(kept), baseAddress: 'http://media.example.org' })).rejects.toThrow(/https address/);
    expect(await service().read('p1')).toEqual(kept);
  });

  it('another film replaces the first, files and all, and keeps the address and the join', async () => {
    const one = service();
    const first = await one.takeFilm('p1', source, scenes);
    await one.change('p1', { ...asChange(first), baseAddress: 'visuals', joinStyle: 'cut' });
    const second = await one.takeFilm('p1', film('Other.mov', 7, 'smptebars'), scenes);
    expect(second.storyboard.films.film.sha256).not.toBe(first.storyboard.films.film.sha256);
    expect([second.baseAddress, second.storyboard.joinStyle]).toEqual(['visuals', 'cut']);
    // the clips stand where they stood, but their pictures are the new film's
    expect(second.storyboard.clips['scene-1']).toMatchObject({ inMs: first.storyboard.clips['scene-1'].inMs, outMs: first.storyboard.clips['scene-1'].outMs });
    expect(second.storyboard.clips['scene-1'].poster!.sha256).not.toBe(first.storyboard.clips['scene-1'].poster!.sha256);
    expect(fs.readdirSync(second.packFolder).sort()).toEqual([...packFiles(second.storyboard), 'storyboard.json'].sort());
    expect(fs.existsSync(path.join(second.packFolder, first.storyboard.films.film.fileName))).toBe(false);
  });

  it('what is not a film is refused and changes nothing; two requests at once take their turns', async () => {
    const one = service();
    const notes = path.join(work, 'notes.txt');
    fs.writeFileSync(notes, 'words');
    await expect(one.takeFilm('p1', notes, scenes)).rejects.toMatchObject({ code: 'NOT_A_FILM' });
    await expect(one.takeFilm('p1', source, [])).rejects.toThrow(/arrange the song first/);
    expect((await one.read('p1')).storyboard).toEqual(EMPTY_STORYBOARD);

    const [a, b] = await Promise.all([one.takeFilm('p1', source, scenes), one.takeFilm('p1', source, scenes.slice(0, 2))]);
    expect(Object.keys(a.storyboard.clips)).toHaveLength(3);
    expect(Object.keys(b.storyboard.clips)).toHaveLength(2);
    expect(await one.read('p1')).toEqual(b);
    expect(fs.readdirSync(b.packFolder).sort()).toEqual([...packFiles(b.storyboard), 'storyboard.json'].sort());
  });

  it('a run that is stopped leaves the song as it was and none of its own files', async () => {
    const one = service();
    // stopped once the film is ready and before the stills: the new film is in the folder at that moment
    const first = new AbortController();
    await expect(one.takeFilm('p1', source, scenes, { signal: first.signal, onProgress: ({ what, done }) => what === 'film' && done === 1 && first.abort() })).rejects.toMatchObject({ code: 'STOPPED' });
    const folder = (await one.read('p1')).packFolder;
    expect(fs.existsSync(folder) ? fs.readdirSync(folder) : []).toEqual([]);

    const made = await one.takeFilm('p1', source, scenes);
    const second = new AbortController();
    await expect(one.takeFilm('p1', film('Other.mov', 7, 'smptebars'), scenes, { signal: second.signal, onProgress: ({ what, done }) => what === 'film' && done === 1 && second.abort() })).rejects.toMatchObject({ code: 'STOPPED' });
    expect(await one.read('p1')).toEqual(made);
    expect(fs.readdirSync(folder).sort()).toEqual([...packFiles(made.storyboard), 'storyboard.json'].sort());
  });

  it('one scene gets a clip of its own; the film is laid along the song again; a still can be read to show it', async () => {
    const one = service();
    const first = await one.takeFilm('p1', source, scenes);
    const own = await one.takeClip('p1', film('Bridge.mov', 3, 'smptebars'), scenes[1]);
    expect(Object.keys(own.storyboard.films).sort()).toEqual(['clip-scene-2', 'film']);
    expect(own.storyboard.clips['scene-2']).toMatchObject({ film: 'clip-scene-2', inMs: 0, outMs: 2000, tailHandleMs: 1000, madeFor: 'part-b' });
    expect(own.storyboard.clips['scene-1']).toEqual(first.storyboard.clips['scene-1']);
    expect(fs.readdirSync(own.packFolder).sort()).toEqual([...packFiles(own.storyboard), 'storyboard.json'].sort());
    expect(packFiles(own.storyboard)).toHaveLength(8);

    const still = await one.still('p1', 'scene-2');
    expect(still!.bytes.equals(fs.readFileSync(path.join(own.packFolder, own.storyboard.clips['scene-2'].poster!.fileName)))).toBe(true);
    expect(still!.mime).toBe(own.storyboard.clips['scene-2'].poster!.fileName.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
    expect(await one.still('p1', 'scene-9')).toBeNull();
    expect(await one.still('p1', '__proto__')).toBeNull();

    // the arrangement lost its middle part: laid along again, the film covers the two that are left, and the clip's film goes
    const left = [scenes[0], { ...scenes[2], sceneId: 'scene-2', startMs: 2000 }];
    const again = await one.layAlong('p1', left);
    expect(Object.keys(again.storyboard.films)).toEqual(['film']);
    expect(Object.entries(again.storyboard.clips).map(([id, c]) => [id, c.inMs, c.madeFor])).toEqual([['scene-1', 0, 'part-a'], ['scene-2', 2000, 'part-c']]);
    expect(fs.readdirSync(again.packFolder).sort()).toEqual([...packFiles(again.storyboard), 'storyboard.json'].sort());
    expect(packFiles(again.storyboard)).toHaveLength(5);

    await one.forget('p1');
    await expect(one.layAlong('p1', scenes)).rejects.toThrow(/choose one first/);
  });

  it('a frame of the ready film can be looked at: another time, another frame; nothing is added to the folder', async () => {
    const made = await service().takeFilm('p1', source, scenes);
    const before = fs.readdirSync(made.packFolder).sort();
    const [early, late, past] = [await service().frame('p1', 'film', 500), await service().frame('p1', 'film', 5000), await service().frame('p1', 'film', 999_999)];
    for (const frame of [early, late, past]) expect([frame?.mime, frame?.bytes.subarray(0, 2).toString('hex')]).toEqual(['image/jpeg', 'ffd8']);
    expect(early!.bytes.equals(late!.bytes)).toBe(false);
    expect(await service().frame('p1', 'nothing', 0)).toBeNull();
    expect(await service().frame('p1', 'film', NaN)).toBeNull();
    expect(await service().frame('p9', 'film', 0)).toBeNull();
    expect(fs.readdirSync(made.packFolder).sort()).toEqual(before);
  });

  it('the middle of a scene\'s picture is the point that was chosen: its still shows that side of the film', async () => {
    // red on the left half, blue on the right
    const halves = path.join(work, 'Halves.mov');
    execFileSync(BINARY, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x360:r=24:d=7', '-f', 'lavfi', '-i', 'color=c=blue:s=320x360:r=24:d=7',
      '-filter_complex', 'hstack', '-c:v', 'mpeg4', '-q:v', '3', halves]);
    const first = await service().takeFilm('p1', halves, scenes);
    const colourOf = (fileName: string): number[] => [...execFileSync(BINARY, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-i', path.join(first.packFolder, fileName), '-vf', 'scale=1:1', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])];
    const moved = asChange(first);
    const changed = await service().change('p1', { ...moved, clips: {
      ...moved.clips,
      'scene-1': { ...moved.clips['scene-1'], focalPoint: [0.1, 0.5] },
      'scene-2': { ...moved.clips['scene-2'], focalPoint: [0.9, 0.5] },
    } });
    const [left, right, middle] = ['scene-1', 'scene-2', 'scene-3'].map((id) => colourOf(changed.storyboard.clips[id].poster!.fileName));
    expect(left[0]).toBeGreaterThan(200);
    expect(left[2]).toBeLessThan(60);
    expect(right[2]).toBeGreaterThan(200);
    expect(right[0]).toBeLessThan(60);
    // the middle of the film: half of each
    expect(Math.abs(middle[0] - middle[2])).toBeLessThan(60);
    // the point was kept, and only the two moved clips were cut anew
    expect(changed.storyboard.clips['scene-1'].focalPoint).toEqual([0.1, 0.5]);
    expect(changed.storyboard.clips['scene-3'].poster).toEqual(first.storyboard.clips['scene-3'].poster);
    expect(changed.storyboard.clips['scene-1'].poster).not.toEqual(first.storyboard.clips['scene-1'].poster);
  });

  it('taking the pictures away leaves an empty storyboard and no file', async () => {
    const one = service();
    const made = await one.takeFilm('p1', source, scenes);
    const gone = await one.forget('p1');
    expect(gone.storyboard).toEqual(EMPTY_STORYBOARD);
    expect(fs.readdirSync(made.packFolder)).toEqual([]);
    expect(await visualsForExport(storyboardStoreIn(path.join(work, 'visuals')), 'p1', 3)).toEqual({ visuals: null, notes: [], pack: null });
  });
});
