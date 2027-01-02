/**
 * The pack service with the ffmpeg that comes with the app (resources/ffmpeg/<arch>/, `node scripts/stage-ffmpeg.js`),
 * on a film this test makes itself. The runs that need the binary skip where none is staged.
 */
import { execFileSync, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { checkStoryboard, songVisualObjects, storyboardAlongArrangement, type Storyboard } from '../../../../shared/sasplay/song-visuals';
import { ffmpegPath } from '../../ffmpeg-compress';
import { getNativeBinaryArchDir } from '../../../../shared/paths';
import { fileWord, filmFacts, packFiles, readyFilm, sweepPack, VisualPackError, visualPackTools, withScenePictures } from '../visual-pack';

const BINARY = ffmpegPath({
  isPackaged: false, resourcesPath: '', projectRoot: path.resolve(__dirname, '..', '..', '..', '..', '..'), archDir: getNativeBinaryArchDir(), platform: process.platform,
});
const staged = fs.existsSync(BINARY);
const withFfmpeg = staged ? describe : describe.skip;

describe('names and refusals that need no ffmpeg', () => {
  it('a word for a file name is plain and never empty', () => {
    expect(fileWord('Night Drive (final) v2')).toBe('night-drive-final-v2');
    expect(fileWord('../../etc/passwd')).toBe('etc-passwd');
    expect(fileWord('夜')).toBe('film');
    expect(fileWord('x'.repeat(90))).toHaveLength(40);
  });

  it('a missing ffmpeg is said in words about the film, with the way to restore it', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const missing = path.join(os.tmpdir(), `no-ffmpeg-${process.pid}`, 'ffmpeg');
    await expect(visualPackTools(missing)).rejects.toMatchObject({ code: 'FFMPEG_MISSING', message: expect.stringMatching(/^A film needs ffmpeg, which comes with /) });
    warn.mockRestore();
  });

  it('the files of a pack are the ones the storyboard names', () => {
    const sha256 = 'ab'.repeat(32);
    const film = { fileName: 'a-stage-11111111.mp4', sha256, bytes: 9, width: 2, height: 2, durationMs: 9000, gopMs: 1000, mime: 'video/mp4' as const, codecs: 'avc1.64001f' };
    const board: Storyboard = {
      version: 1, joinStyle: 'cut', films: { a: film, unused: { ...film, fileName: 'b-stage-22222222.mp4' } },
      clips: { one: { film: 'a', inMs: 0, outMs: 3000, tailHandleMs: 0, overflow: 'fit-rate', focalPoint: [0.5, 0.5], poster: { fileName: 'one-poster-33333333.webp', sha256 } } },
    };
    expect(packFiles(board)).toEqual(['a-stage-11111111.mp4', 'one-poster-33333333.webp']);
  });
});

withFfmpeg('with the staged ffmpeg', () => {
  jest.setTimeout(180_000);
  let work = '';
  let source = '';
  let pack = '';

  const said = (args: string[]) => String(spawnSync(BINARY, ['-hide_banner', '-nostdin', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stderr);

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-pack-'));
    source = path.join(work, 'A Film (source).mov');
    pack = path.join(work, 'pack');
    // 6 s of moving picture at 1920x1080 and 30 frames a second, with a tone: larger, faster and louder than a player wants
    execFileSync(BINARY, [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-shortest', source,
    ]);
  });

  afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

  it('reads the facts of a film and refuses what is not one', async () => {
    const tools = await visualPackTools(BINARY);
    expect(await filmFacts(tools, source)).toMatchObject({ width: 1920, height: 1080, hasSound: true, fps: 30 });
    const text = path.join(work, 'notes.txt');
    fs.writeFileSync(text, 'not a film');
    await expect(filmFacts(tools, text)).rejects.toMatchObject({ code: 'NOT_A_FILM', message: 'notes.txt is not a film this app can read (no picture, or no length).' });
    await expect(filmFacts(tools, path.join(work, 'absent.mp4'))).rejects.toBeInstanceOf(VisualPackError);
  });

  it('makes the stage film, the stills and the loops a player needs, named after their content', async () => {
    const tools = await visualPackTools(BINARY);
    const before = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
    const film = await readyFilm(tools, source, pack, 'A Film (source)');

    // the source is only read
    expect(crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex')).toBe(before);

    // named after its content; the facts are the result's own
    const bytes = fs.readFileSync(path.join(pack, film.fileName));
    expect(film.sha256).toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
    expect(film.fileName).toBe(`a-film-source-stage-${film.sha256.slice(0, 8)}.mp4`);
    expect(film).toMatchObject({ width: 1280, height: 720, gopMs: 1000, mime: 'video/mp4', codecs: 'avc1.64001f', bytes: bytes.length });
    expect(Math.abs(film.durationMs - 6000)).toBeLessThan(120);
    // at most 3.5 megabits a second, with room for the container: a moving test picture is the hardest case
    expect(film.bytes).toBeLessThan((3_500_000 / 8) * 6 * 1.15);

    // no sound, 24 frames a second
    const report = said(['-i', path.join(pack, film.fileName)]);
    expect(report).toMatch(/Video: h264 \(High\)/);
    expect(report).toMatch(/ 24 fps/);
    expect(report).not.toMatch(/Audio:/);

    // the index stands before the picture data, so a player starts before the file has arrived whole
    expect(bytes.indexOf(Buffer.from('moov'))).toBeGreaterThan(0);
    expect(bytes.indexOf(Buffer.from('moov'))).toBeLessThan(bytes.indexOf(Buffer.from('mdat')));

    // a key frame every second, and no other
    const keys = [...said(['-skip_frame', 'nokey', '-i', path.join(pack, film.fileName), '-an', '-vf', 'showinfo', '-f', 'null', '-']).matchAll(/pts_time:([\d.]+)/g)]
      .map((found) => Number(found[1]));
    expect(keys.length).toBeGreaterThanOrEqual(6);
    keys.forEach((at, index) => expect(Math.abs(at - index)).toBeLessThan(0.05));

    // the same film again is the same file, not a second one
    const again = await readyFilm(tools, source, pack, 'A Film (source)');
    expect(again.fileName).toBe(film.fileName);
    expect(fs.readdirSync(pack).filter((name) => name.endsWith('.mp4'))).toEqual([film.fileName]);

    // stills and loops for two scenes of 3 s each
    const board = await withScenePictures(tools, pack, storyboardAlongArrangement('film', film, [{ sceneId: 'Dawn', lengthMs: 3000 }, { sceneId: 'Road', lengthMs: 2900 }], { tailMs: 100 }));
    checkStoryboard(board);
    expect(Object.keys(board.clips)).toEqual(['Dawn', 'Road']);
    for (const [sceneId, clip] of Object.entries(board.clips)) {
      const word = sceneId.toLowerCase();
      expect(clip.poster?.fileName).toMatch(new RegExp(`^${word}-poster-[0-9a-f]{8}\\.${tools.posterKind}$`));
      expect(clip.loop?.fileName).toMatch(new RegExp(`^${word}-loop-[0-9a-f]{8}\\.mp4$`));
      const loop = said(['-i', path.join(pack, clip.loop!.fileName)]);
      expect(loop).toMatch(/, 256x256[ ,[]/);
      expect(loop).not.toMatch(/Audio:/);
      expect(loop).toMatch(/Duration: 00:00:02\.[45]/);
      expect(said(['-i', path.join(pack, clip.poster!.fileName)])).toMatch(/, 256x256[ ,[]/);
      expect(clip.poster!.sha256).toBe(crypto.createHash('sha256').update(fs.readFileSync(path.join(pack, clip.poster!.fileName))).digest('hex'));
    }
    // two scenes of one film show different pictures
    expect(board.clips.Dawn.poster!.sha256).not.toBe(board.clips.Road.poster!.sha256);
    expect(board.clips.Dawn.loop!.sha256).not.toBe(board.clips.Road.loop!.sha256);

    // what a published song carries names exactly the files of the pack
    const objects = songVisualObjects(board, 'https://media.example.org/films')!;
    const named = JSON.stringify(objects).match(/https:\/\/media\.example\.org\/films\/[^"]+/g)!.map((at) => at.split('/').pop()).sort();
    expect(named).toEqual(packFiles(board));
    expect(fs.readdirSync(pack).sort()).toEqual(packFiles(board));

    // sweeping removes what the storyboard no longer names, and only files of its own kinds
    fs.writeFileSync(path.join(pack, 'old-stage-00000000.mp4'), 'old');
    fs.writeFileSync(path.join(pack, 'storyboard.json'), '{}');
    fs.writeFileSync(path.join(pack, 'notes.txt'), 'mine');
    expect(await sweepPack(pack, board)).toEqual(['old-stage-00000000.mp4']);
    expect(fs.readdirSync(pack).sort()).toEqual([...packFiles(board), 'notes.txt', 'storyboard.json'].sort());
  });

  it('an encoder that is listed but does not work here is passed over for the next', async () => {
    const real = await visualPackTools(BINARY);
    const tools = { ...real, encoders: ['h264_mf' as const, ...real.encoders.filter((name) => name !== 'h264_mf')] };
    if (process.platform === 'win32') return; // there it works
    const folder = path.join(work, 'fallback');
    const film = await readyFilm(tools, source, folder, 'fallback');
    expect(film.width).toBe(1280);
    expect(fs.readdirSync(folder)).toEqual([film.fileName]);
    await expect(readyFilm({ ...real, encoders: ['h264_mf'] }, source, path.join(work, 'none'), 'none')).rejects.toMatchObject({ code: 'FFMPEG_FAILED' });
    expect(fs.readdirSync(path.join(work, 'none'))).toEqual([]);
  });

  it('stops when asked, and leaves no unfinished file', async () => {
    const tools = await visualPackTools(BINARY);
    const stopped = path.join(work, 'stopped');
    const stop = new AbortController();
    const going = readyFilm(tools, source, stopped, 'stop me', stop.signal);
    setTimeout(() => stop.abort(), 150);
    await expect(going).rejects.toMatchObject({ code: 'STOPPED' });
    expect(fs.existsSync(stopped) ? fs.readdirSync(stopped) : []).toEqual([]);
  });
});
