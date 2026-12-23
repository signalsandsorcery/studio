/**
 * @jest-environment node
 *
 * The panels' user presets on disk (plugin-preset-service.ts), in a temporary folder. The sound of an applied preset
 * and the restarts are tests/e2e-electron/user-presets.spec.ts.
 */
import type { Dirent } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PluginPresetService } from '../plugin-preset-service';

jest.mock('fs', () => ({ ...jest.requireActual<typeof import('fs')>('fs') }));
// The mocked module itself: a spy on an imported namespace is refused.
const fs = jest.requireMock<typeof import('fs')>('fs');

const PANEL = '@test/synth';
const FOLDER = '@test_synth';
let base: string;
let root: string;
let notice: jest.Mock;
let service: PluginPresetService;

const fresh = (panel = PANEL) => new PluginPresetService(panel, () => root, notice);
const files = () => fs.readdirSync(path.join(root, FOLDER)).sort();
/** Every file under the temporary folder, so that one written elsewhere is seen. */
const everything = () => (fs.readdirSync(base, { recursive: true, withFileTypes: true }) as Dirent[]).filter((e) => e.isFile()).length;
const fails = (call: () => unknown): unknown => { try { call(); } catch (e) { return e; } return 'it did not fail'; };
const osError = (code: string) => Object.assign(Error(`${code}: made by the test`), { code });

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-presets-'));
  root = path.join(base, 'a', 'b', 'plugin-presets');
  notice = jest.fn();
  service = fresh();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('save, list, delete', () => {
  it('no preset yet: an empty list, and nothing is made on disk', () => {
    expect(service.getPresets()).toEqual([]);
    expect(everything()).toBe(0);
  });

  it('a new start of the app gives back exactly what was saved', () => {
    const data = { state: 'QUJD'.repeat(50_000), zones: [{ rootKey: 60, gain: 0.1 }], text: 'é \u2028 "q"', none: null };
    const saved = service.save({ name: 'Warm', category: 'Pads', data });
    expect(saved).toEqual({ id: expect.any(String), name: 'Warm', category: 'Pads', isBuiltIn: false, data });
    expect(fresh().getPresets()).toEqual([saved]);
  });

  it('the answer is what is kept: a value JSON drops is not in it', () => {
    const saved = service.save({ name: 'a', data: { kept: 1, dropped: undefined } });
    expect(saved.data).toStrictEqual({ kept: 1 });
    expect(fresh().getPresets()).toStrictEqual([saved]);
  });

  it('by name, and one category when asked', () => {
    service.save({ name: 'b', category: 'Pads', data: {} });
    service.save({ name: 'a', data: {} });
    service.save({ name: 'c', category: 'Leads', data: {} });
    expect(service.getPresets().map((p) => [p.name, p.category])).toEqual([['a', null], ['b', 'Pads'], ['c', 'Leads']]);
    expect(service.getPresets('Pads').map((p) => p.name)).toEqual(['b']);
    expect(service.getPresets('None')).toEqual([]);
  });

  it('a deleted preset is gone, the others stay; an unknown id is not a success', () => {
    const a = service.save({ name: 'a', data: {} });
    const b = service.save({ name: 'b', data: {} });
    expect(service.delete(a.id)).toBe(true);
    expect(fresh().getPresets()).toEqual([b]);
    expect(service.delete(a.id)).toBe(false);
  });

  it('a renamed preset keeps its id, its category and its data', () => {
    const a = service.save({ name: 'a', category: 'Pads', data: { n: 1 } });
    expect(service.rename(a.id, '../b')).toEqual({ ...a, name: '../b' });
    expect(fresh().getPresets()).toEqual([{ ...a, name: '../b' }]);
    expect(files()).toEqual([`${a.id}.json`]);
  });

  it('a rename to a taken or an empty name, or of a preset that is gone, changes nothing', () => {
    const a = service.save({ name: 'a', data: { n: 1 } });
    const b = service.save({ name: 'b', data: { n: 2 } });
    expect(fails(() => service.rename(a.id, 'b'))).toMatchObject({ code: 'VALIDATION_ERROR', details: { reason: 'NAME_TAKEN' } });
    expect(fails(() => service.rename(a.id, ' '))).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(fails(() => service.rename('../a', 'c'))).toMatchObject({ details: { reason: 'PRESET_NOT_FOUND' } });
    expect(fresh().getPresets()).toEqual([a, b]);
    expect(service.rename(a.id, 'a')).toEqual(a);
  });

  it('a delete the disk refuses says so', () => {
    const a = service.save({ name: 'a', data: {} });
    jest.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw osError('EACCES'); });
    expect(fails(() => service.delete(a.id))).toMatchObject({ code: 'ENGINE_ERROR', details: { reason: 'PRESET_NOT_DELETED' } });
  });

  it('each panel has its own, also when two panels\' folders have one name', () => {
    const other = fresh('@test.synth'.replace('.', '+'));
    const mine = service.save({ name: 'same', data: { n: 1 } });
    const theirs = other.save({ name: 'same', data: { n: 2 } });
    expect(service.getPresets()).toEqual([mine]);
    expect(other.getPresets()).toEqual([theirs]);
    expect(service.delete(theirs.id)).toBe(false);
    expect(other.getPresets()).toEqual([theirs]);
    expect(notice).not.toHaveBeenCalled();
  });
});

describe('the name is text, never a path', () => {
  it.each([['slashes', 'a/b\\c'], ['parent folders', '../../../../escape'], ['an absolute path', '/etc/x'], ['one dot', '.'], ['two dots', '..'],
    ['a hidden file', '.hidden'], ['a drive', 'C:\\x'], ['a zero byte', 'a\0b'], ['a reserved name', 'CON'], ['5,000 characters', 'x'.repeat(5000)]])('%s', (_what, name) => {
    const saved = service.save({ name, data: { ok: true } });
    expect(files()).toEqual([`${saved.id}.json`]);
    expect(everything()).toBe(1);
    expect(fresh().getPresets()).toEqual([saved]);
    expect(service.delete(saved.id)).toBe(true);
    expect(everything()).toBe(0);
  });

  it.each<[unknown, string]>([['', 'empty'], ['  \n', 'blank'], [undefined, 'missing'], [7, 'a number']])('%p is refused (%s), and nothing is written', (name, _what) => {
    expect(fails(() => service.save({ name, data: {} } as never))).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(everything()).toBe(0);
  });

  it('an id from outside is looked up, never made into a path', () => {
    service.save({ name: 'a', data: {} });
    fs.writeFileSync(path.join(root, 'victim.json'), '{}');
    expect(service.delete('../victim')).toBe(false);
    expect(fs.existsSync(path.join(root, 'victim.json'))).toBe(true);
  });

  it('the same name again replaces that preset and keeps its id', () => {
    const first = service.save({ name: 'Warm', category: 'Pads', data: { n: 1 } });
    const second = service.save({ name: 'Warm', data: { n: 2 } });
    expect(second).toEqual({ id: first.id, name: 'Warm', category: null, isBuiltIn: false, data: { n: 2 } });
    expect(fresh().getPresets()).toEqual([second]);
  });
});

describe('what cannot be saved', () => {
  it.each<[string, unknown, unknown]>([['no data', undefined, 'c'], ['a list', [1], 'c'], ['a category that is no text', {}, 5]])('%s is refused', (_what, data, category) => {
    expect(fails(() => service.save({ name: 'a', data, category } as never))).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(everything()).toBe(0);
  });

  it('data JSON cannot hold is refused; a call with no options too', () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(fails(() => service.save({ name: 'a', data: loop }))).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(fails(() => service.save(null as never))).toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it.each(['writeFileSync', 'fsyncSync'] as const)('a full disk (%s): the typed error, the old preset whole, nothing left over', (step) => {
    const old = service.save({ name: 'Warm', data: { n: 1 } });
    const real = fs[step] as (...a: unknown[]) => void;
    jest.spyOn(fs, step).mockImplementation(((...a: unknown[]) => {
      if (step === 'writeFileSync') real(a[0], '{"half');
      throw osError('ENOSPC');
    }) as never);
    expect(fails(() => service.save({ name: 'Warm', data: { n: 2 } }))).toMatchObject({ code: 'ENGINE_ERROR', details: { reason: 'DISK_SPACE' }, message: expect.stringContaining('Not enough free disk space to save this preset') });
    jest.restoreAllMocks();
    expect(fresh().getPresets()).toEqual([old]);
    expect(files()).toEqual([`${old.id}.json`]);
  });

  it('a refused rename is named, and is not called a full disk', () => {
    jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw osError('EACCES'); });
    expect(fails(() => service.save({ name: 'a', data: {} }))).toMatchObject({ code: 'ENGINE_ERROR', details: { reason: 'PRESET_NOT_SAVED' } });
    expect(files()).toEqual([]);
  });

  it('the new file is flushed before it takes the old one\'s place', () => {
    const order: string[] = [];
    for (const step of ['fsyncSync', 'renameSync'] as const) {
      const real = fs[step] as (...a: unknown[]) => void;
      jest.spyOn(fs, step).mockImplementation(((...a: unknown[]) => { order.push(step); real(...a); }) as never);
    }
    service.save({ name: 'a', data: {} });
    expect(order).toEqual(['fsyncSync', 'renameSync']);
  });
});

describe('damaged files', () => {
  const good = (id: string) => ({ version: 1, id, pluginId: PANEL, name: 'x', category: null, data: {}, createdAt: '', updatedAt: '' });
  const ID = '11111111-1111-4111-8111-111111111111';

  it.each<[string, string]>([
    ['cut short', '{"version":1,"id'],
    ['empty', ''],
    ['no object', '[]'],
    ['of a newer version', JSON.stringify({ ...good(ID), version: 2 })],
    ['another preset\'s', JSON.stringify(good('22222222-2222-4222-8222-222222222222'))],
    ['with no name', JSON.stringify({ ...good(ID), name: undefined })],
    ['with no data', JSON.stringify({ ...good(ID), data: 'x' })],
    ['with a wrong category', JSON.stringify({ ...good(ID), category: 3 })],
    ['with no panel', JSON.stringify({ ...good(ID), pluginId: null })],
  ])('%s: skipped, reported once, left as it is, and the others are listed', (_what, text) => {
    const other = service.save({ name: 'Good', data: {} });
    const bad = path.join(root, FOLDER, `${ID}.json`);
    fs.writeFileSync(bad, text);
    expect(service.getPresets()).toEqual([other]);
    expect(service.getPresets()).toEqual([other]);
    expect(notice.mock.calls).toEqual([[bad]]);
    expect(service.save({ name: 'More', data: {} }).name).toBe('More');
    expect(fs.readFileSync(bad, 'utf8')).toBe(text);
  });

  it('a notice that cannot be shown hides nothing', () => {
    const other = service.save({ name: 'Good', data: {} });
    fs.writeFileSync(path.join(root, FOLDER, `${ID}.json`), '');
    notice.mockImplementation(() => { throw Error('no window'); });
    expect(service.getPresets()).toEqual([other]);
  });

  it('a file that is no preset, and a save that was cut off, are not presets', () => {
    const other = service.save({ name: 'Good', data: {} });
    fs.writeFileSync(path.join(root, FOLDER, '.DS_Store'), 'x');
    fs.writeFileSync(path.join(root, FOLDER, `${ID}.tmp`), '{"half');
    expect(service.getPresets()).toEqual([other]);
    expect(notice).not.toHaveBeenCalled();
  });

  it('a folder that cannot be read is an error, never an empty list', () => {
    jest.spyOn(fs, 'readdirSync').mockImplementation(() => { throw osError('EACCES'); });
    expect(fails(() => service.getPresets())).toMatchObject({ code: 'ENGINE_ERROR', details: { reason: 'PRESETS_UNREADABLE' } });
  });
});
