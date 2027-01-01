import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { pickedProjectPath } from '../picked-project';

describe('what a person picked, as a project', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'picked-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('a folder with one project in it means that project', async () => {
    fs.mkdirSync(path.join(dir, 'Song.sasproject'));
    fs.mkdirSync(path.join(dir, 'Bounces'));
    fs.writeFileSync(path.join(dir, 'notes.txt'), '');
    fs.writeFileSync(path.join(dir, 'A file.sasproject'), '');
    expect(await pickedProjectPath(dir)).toBe(path.join(dir, 'Song.sasproject'));
  });

  it('two projects, none, a project one folder further down, a file, a folder that is not there: as picked', async () => {
    expect(await pickedProjectPath(dir)).toBe(dir);
    fs.mkdirSync(path.join(dir, 'Deep', 'Song.sasproject'), { recursive: true });
    expect(await pickedProjectPath(dir)).toBe(dir);
    fs.mkdirSync(path.join(dir, 'A.sasproject'));
    fs.mkdirSync(path.join(dir, 'B.sasproject'));
    expect(await pickedProjectPath(dir)).toBe(dir);
    const file = path.join(dir, 'notes.txt');
    fs.writeFileSync(file, '');
    expect(await pickedProjectPath(file)).toBe(file);
    expect(await pickedProjectPath(path.join(dir, 'Gone'))).toBe(path.join(dir, 'Gone'));
  });

  it('a pick inside a project means the project, also where its folder holds another one', async () => {
    const project = path.join(dir, 'Song.sasproject');
    fs.mkdirSync(path.join(project, 'audio', 'Inner.sasproject'), { recursive: true });
    expect(await pickedProjectPath(path.join(project, 'audio'))).toBe(project);
  });
});
