/** The sounds a musician saves, kept in this browser. Desktop's rules on a disk: plugin-preset-service.test.ts. */
import { BrowserPluginPresets } from '../browserPluginPresets';
import { STORAGE_FULL } from '../browserStoredRecords';
import type { PluginPresetInfo } from '../../../shared/types/plugin-sdk.types';

const [SYNTH, BASS] = ['@test/synth', '@test/bass'];
const warn = jest.fn();
const open = () => new BrowserPluginPresets('test-', warn);
const save = (name: string, data: Record<string, unknown> = { descriptor: name }, panel = SYNTH) =>
  open().invoke(panel, 'savePluginPreset', [{ name, category: 'Sounds', data }]) as Promise<PluginPresetInfo>;
const names = (panel = SYNTH) => open().list(panel, 'Sounds').map((p) => p.name);

beforeEach(() => {
  localStorage.clear();
  warn.mockClear();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

it('gives a panel its own sounds back after a reload, by name', async () => {
  const warm = await save('Warm');
  await save('Air');
  await save('Low', {}, BASS);
  expect(open().list(SYNTH)).toEqual([expect.objectContaining({ name: 'Air' }), warm]);
  expect(names(BASS)).toEqual(['Low']);
  expect(open().list(SYNTH, 'Others')).toEqual([]);
});

it('replaces a sound of the same name, renames one, and deletes one', async () => {
  const { id } = await save('Warm', { descriptor: 1 });
  expect(await save('Warm', { descriptor: 2 })).toMatchObject({ id, data: { descriptor: 2 } });
  await save('Air');
  await expect(open().invoke(SYNTH, 'renamePluginPreset', [id, 'Air'])).rejects.toMatchObject({ details: { reason: 'NAME_TAKEN' } });
  expect(await open().invoke(SYNTH, 'renamePluginPreset', [id, 'Warmer'])).toMatchObject({ id, name: 'Warmer', data: { descriptor: 2 } });
  await expect(open().invoke(BASS, 'deletePluginPreset', [id])).rejects.toMatchObject({ details: { reason: 'PRESET_NOT_FOUND' } });
  expect(names()).toEqual(['Air', 'Warmer']);
  await open().invoke(SYNTH, 'deletePluginPreset', [id]);
  expect(names()).toEqual(['Air']);
});

it('says when the storage is full, and keeps the sound that was there', async () => {
  await save('Warm', { descriptor: 1 });
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('no room', 'QuotaExceededError'); });
  await expect(save('Warm', { descriptor: 2 })).rejects.toMatchObject({ message: STORAGE_FULL });
  expect(open().list(SYNTH)).toMatchObject([{ data: { descriptor: 1 } }]);
});

it('skips a damaged sound, leaves it as it is and says so once', async () => {
  const { id } = await save('Warm');
  await save('Air');
  const key = `test-plugin-preset:${SYNTH}:${id}`;
  localStorage.setItem(key, '{"half":');
  const presets = open();
  presets.list(SYNTH);
  expect(presets.list(SYNTH).map((p) => p.name)).toEqual(['Air']);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(key)).toBe('{"half":');
});
