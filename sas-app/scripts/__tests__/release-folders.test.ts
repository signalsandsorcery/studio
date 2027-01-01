/**
 * @jest-environment node
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

interface Pin { files: number; sha256: string }
interface Folders {
  assertReleaseFolders(at: { root: string; pins?: Record<string, Pin> }): void;
  pinOf(root: string): Pin;
  stageReleaseFolders(how: { from: string; resources: string; pins?: Record<string, Pin> }): void;
}
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertReleaseFolders, pinOf, stageReleaseFolders } = require('../release-folders') as Folders;

describe('the folders of a package that this repository cannot make', () => {
  let scratch: string;
  let from: string;
  let resources: string;
  let pins: Record<string, Pin>;
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'release-folders-'));
    from = path.join(scratch, 'from');
    resources = path.join(scratch, 'resources');
    fs.mkdirSync(resources);
    write(path.join(from, 'sounds', 'VERSION'), '1');
    write(path.join(from, 'sounds', 'set', 'bass.json'), '{}');
    write(path.join(from, 'extension', 'main.cjs'), 'run()');
    pins = { sounds: pinOf(path.join(from, 'sounds')), extension: pinOf(path.join(from, 'extension')) };
  });
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  it('copies them whole, and nothing of an older one is left', () => {
    write(path.join(resources, 'sounds', 'set', 'old.json'), '{}');
    write(path.join(resources, 'other', 'kept'), 'x');
    stageReleaseFolders({ from, resources, pins });
    expect(pinOf(path.join(resources, 'sounds'))).toEqual({ ...pins.sounds, files: 2 });
    expect(fs.readFileSync(path.join(resources, 'extension', 'main.cjs'), 'utf8')).toBe('run()');
    expect(fs.existsSync(path.join(resources, 'other', 'kept'))).toBe(true);
  });

  it.each<[string, (root: string) => void]>([
    ['a file is missing', (root) => fs.rmSync(path.join(root, 'sounds', 'set', 'bass.json'))],
    ['a file is changed', (root) => write(path.join(root, 'sounds', 'set', 'bass.json'), '{ }')],
    ['a file has another name', (root) => fs.renameSync(path.join(root, 'sounds', 'VERSION'), path.join(root, 'sounds', 'Version2'))],
    ['a file is too many', (root) => write(path.join(root, 'sounds', '.DS_Store'), '')],
  ])('refuses when %s, and replaces nothing', (_, harm) => {
    write(path.join(resources, 'sounds', 'before'), 'x');
    harm(from);
    expect(() => stageReleaseFolders({ from, resources, pins })).toThrow('sounds is not the pinned one');
    expect(fs.readdirSync(resources)).toEqual(['sounds']);
    expect(fs.existsSync(path.join(resources, 'sounds', 'before'))).toBe(true);
  });

  it('names the folder that is not there', () => {
    fs.rmSync(path.join(from, 'extension'), { recursive: true });
    expect(() => assertReleaseFolders({ root: from, pins })).toThrow('Not staged: extension');
  });

  it('staging from the place where they are leaves them there', () => {
    stageReleaseFolders({ from, resources: from, pins });
    expect(() => assertReleaseFolders({ root: from, pins })).not.toThrow();
  });

  it('wants an absolute folder', () => expect(() => stageReleaseFolders({ from: 'from', resources, pins })).toThrow('absolute'));
});
