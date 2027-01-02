import fs from 'fs';
import os from 'os';
import path from 'path';

import { EMPTY_STORYBOARD, type Storyboard } from '../../../../shared/sasplay/song-visuals';
import { folderNameOf, storyboardStoreIn } from '../storyboard-store';

const sha256 = 'ab'.repeat(32);
const board: Storyboard = {
  version: 1, joinStyle: 'cut',
  films: { film: { fileName: 'a-stage-11111111.mp4', sha256, bytes: 9, width: 1280, height: 720, durationMs: 9000, gopMs: 1000, mime: 'video/mp4', codecs: 'avc1.64001f' } },
  clips: { dawn: { film: 'film', inMs: 0, outMs: 3000, tailHandleMs: 500, overflow: 'fit-rate', focalPoint: [0.5, 0.25] } },
};

describe('where a project keeps its storyboard', () => {
  let root = '';
  beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), 'storyboards-'))));
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('a project without pictures reads as an empty storyboard, and nothing is made on disk', async () => {
    const store = storyboardStoreIn(root);
    expect(await store.read('project-1')).toEqual({ storyboard: EMPTY_STORYBOARD, baseAddress: '' });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('what is written is what is read, for that project only', async () => {
    const store = storyboardStoreIn(root);
    await store.write('project-1', { storyboard: board, baseAddress: 'https://media.example.org/films/' });
    expect(await store.read('project-1')).toEqual({ storyboard: board, baseAddress: 'https://media.example.org/films' });
    expect(await store.read('project-2')).toEqual({ storyboard: EMPTY_STORYBOARD, baseAddress: '' });
    expect(fs.readdirSync(path.join(root, 'project-1'))).toEqual(['storyboard.json']);
  });

  it('a faulty storyboard or address is refused and what was kept stays', async () => {
    const store = storyboardStoreIn(root);
    await store.write('project-1', { storyboard: board, baseAddress: '' });
    const past = { ...board, clips: { dawn: { ...board.clips.dawn, outMs: 9001 } } };
    await expect(store.write('project-1', { storyboard: past, baseAddress: '' })).rejects.toThrow(/past the film's end/);
    await expect(store.write('project-1', { storyboard: board, baseAddress: 'http://media.example.org' })).rejects.toThrow(/https address/);
    expect(await store.read('project-1')).toEqual({ storyboard: board, baseAddress: '' });
    expect(fs.readdirSync(path.join(root, 'project-1'))).toEqual(['storyboard.json']);
  });

  it('a damaged record is set aside, not trusted and not lost', async () => {
    const store = storyboardStoreIn(root);
    const folder = await store.packFolder('project-1');
    for (const damaged of ['{ not json', JSON.stringify({ version: 2, storyboard: board }), JSON.stringify({ version: 1, storyboard: { ...board, clips: { dawn: { ...board.clips.dawn, film: 'gone' } } } })]) {
      fs.writeFileSync(path.join(folder, 'storyboard.json'), damaged);
      const read = await store.read('project-1');
      expect(read.storyboard).toEqual(EMPTY_STORYBOARD);
      expect(read.setAside).toMatch(/^storyboard\.damaged-\d+\.json$/);
      expect(fs.readFileSync(path.join(folder, read.setAside!), 'utf8')).toBe(damaged);
      expect(fs.existsSync(path.join(folder, 'storyboard.json'))).toBe(false);
      fs.rmSync(path.join(folder, read.setAside!));
    }
  });

  it('a project id never leads out of the root', async () => {
    expect(folderNameOf('a1B2-c3_d4')).toBe('a1B2-c3_d4');
    for (const id of ['../../outside', '/etc', 'a/b', 'a\\b', '..', '.hidden', 'x'.repeat(81), 'with space']) {
      expect(folderNameOf(id)).toMatch(/^p-[0-9a-f]{32}$/);
    }
    expect(folderNameOf('../../outside')).not.toBe(folderNameOf('../outside'));
    expect(() => folderNameOf('')).toThrow(/project id is missing/);
    const store = storyboardStoreIn(root);
    await store.write('../../outside', { storyboard: board, baseAddress: '' });
    expect(fs.readdirSync(root)).toEqual([folderNameOf('../../outside')]);
  });

  it('forgetting a project removes its pictures and nothing else', async () => {
    const store = storyboardStoreIn(root);
    await store.write('project-1', { storyboard: board, baseAddress: '' });
    await store.write('project-2', { storyboard: board, baseAddress: '' });
    await store.forget('project-1');
    await store.forget('never-there');
    expect(fs.readdirSync(root)).toEqual(['project-2']);
  });
});
