/**
 * What a user has saved survives a record that cannot be read and a browser whose storage is full: nothing is written
 * over it, and the user is told in words.
 */
import { PROJECT_UNREADABLE, STORAGE_FULL } from '../browserStoredRecords';

interface Shim {
  binding: Record<'newProject' | 'saveProject' | 'saveProjectAs' | 'openProject' | 'removeProject', (arg?: unknown) => Promise<{ success: boolean; error?: string; projectId: string }>>;
  projectBinding: { createScene(name: string): Promise<{ success: boolean; error?: string }> };
  store: { set(key: string, value: unknown): Promise<void>; get(key: string): Promise<unknown> };
  scene: { setLevel(sceneId: string, db: number): Promise<{ success: boolean; error?: string }> };
  pluginHost: { invoke(pluginId: string, method: string, args: unknown[], sceneId?: string): Promise<unknown> };
}
interface Track { id: string; name: string; volume: number }

const BASS = '@signalsandsorcery/bass-generator';
const TRACKS = 'sas-web-plugin-state-v1';
const scenesKey = (id: string): string => `sas_browser_project_state::${id}`;
const half = (text: string): string => text.slice(0, Math.floor(text.length / 2));
const stored = (): Record<string, string> => Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)!]));

/** The page as a reload finds it: every module new, the storage as given. */
function openPage(saved: Record<string, string> = {}) {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- a fresh module copy needs require
  const { loadBrowserShim } = require('./loadBrowserShim') as typeof import('./loadBrowserShim');
  const api = loadBrowserShim<Shim>(() => { for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value); });
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- a fresh module copy needs require
  const { unreadableProject } = require('../browserUnreadableProject') as typeof import('../browserUnreadableProject');
  return { api, unreadable: unreadableProject };
}

async function savedSong() {
  const { api } = openPage();
  const { projectId } = await api.binding.newProject({ name: 'Song' });
  await api.projectBinding.createScene('Verse');
  await api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'Bass' }], 'scene-1');
  await api.binding.saveProject();
  await api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'Not in the last save' }], 'scene-1');
  return { projectId, saved: stored() };
}
const answer = async (call: Promise<unknown>): Promise<string | undefined> => {
  try { return (await call as { error?: string } | null)?.error; } catch (error) { return (error as Error).message; }
};
const names = async (api: Shim) => (await api.pluginHost.invoke(BASS, 'getPluginTracks', [], 'scene-1') as Track[]).map((t) => t.name);

let toasts: { title: string; message: string }[];
const onToast = (event: Event): void => { toasts.push((event as CustomEvent).detail); };
beforeEach(() => {
  toasts = [];
  window.addEventListener('sas:plugin-toast', onToast);
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => { window.removeEventListener('sas:plugin-toast', onToast); jest.restoreAllMocks(); });

describe('a project whose scenes cannot be read', () => {
  it.each([['cut in half', half], ['not a project', () => '[]'], ['scenes of another shape', () => '{"scenes":7}'],
    ['saved by a newer Studio', (text: string) => JSON.stringify({ ...JSON.parse(text) as object, formatVersion: 2, more: { kept: true } })]])(
    '%s: opening the page and editing leave it as it is, and every edit says why', async (_name, damage) => {
      const { projectId, saved } = await savedSong();
      const key = scenesKey(projectId);
      const damaged = damage(saved[key]);
      const { api, unreadable } = openPage({ ...saved, [key]: damaged });
      expect(localStorage.getItem(key)).toBe(damaged);
      expect(unreadable(projectId)).toEqual({ left: false, text: damaged });

      expect(await answer(api.scene.setLevel('scene-1', -3))).toBe(PROJECT_UNREADABLE);
      expect(await answer(api.projectBinding.createScene('New'))).toBe(PROJECT_UNREADABLE);
      expect(await answer(api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'New' }], 'scene-1'))).toBe(PROJECT_UNREADABLE);
      expect(await answer(api.binding.saveProject())).toBe(PROJECT_UNREADABLE);
      expect(localStorage.getItem(key)).toBe(damaged);
      expect(localStorage.getItem(TRACKS)).toBe(saved[TRACKS]);
      expect(toasts.map((t) => t.message)).toContain(PROJECT_UNREADABLE);
    });

  it('another project opens and saves, and the damaged one is still there afterwards', async () => {
    const { projectId, saved } = await savedSong();
    const damaged = half(saved[scenesKey(projectId)]);
    const { api, unreadable } = openPage({ ...saved, [scenesKey(projectId)]: damaged });
    const other = await api.binding.newProject({ name: 'Other' });
    expect(other.success).toBe(true);
    expect(unreadable(other.projectId)).toBeNull();
    expect((await api.scene.setLevel('scene-1', -3)).success).toBe(true);
    expect(localStorage.getItem(scenesKey(projectId))).toBe(damaged);
  });
});

describe('tracks and notes that cannot be read', () => {
  it('no edit and no save replaces them', async () => {
    const { projectId, saved } = await savedSong();
    const damaged = half(saved[TRACKS]);
    const { api, unreadable } = openPage({ ...saved, [TRACKS]: damaged });
    expect(unreadable(projectId)).toEqual({ left: false, text: damaged });
    expect(await answer(api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'New' }], 'scene-1'))).toBe(PROJECT_UNREADABLE);
    expect(await answer(api.pluginHost.invoke(BASS, 'setSceneData', ['k', 'v'], 'scene-1'))).toBe(PROJECT_UNREADABLE);
    expect(await answer(api.binding.saveProject())).toBe(PROJECT_UNREADABLE);
    jest.spyOn(window, 'prompt').mockReturnValue('Copy');
    expect(await answer(api.binding.saveProjectAs())).toBe(PROJECT_UNREADABLE);
    expect(localStorage.getItem(TRACKS)).toBe(damaged);
  });

  it('leaving keeps their text under its own key, and coming back opens the last save', async () => {
    const { projectId, saved } = await savedSong();
    const damaged = half(saved[TRACKS]);
    const { api, unreadable } = openPage({ ...saved, [TRACKS]: damaged });
    expect((await api.binding.newProject({ name: 'Other' })).success).toBe(true);
    expect(await names(api)).toEqual([]);
    expect(Object.values(stored())).toContain(damaged);

    expect((await api.binding.openProject(projectId)).success).toBe(true);
    expect(await names(api)).toEqual(['Bass']);
    expect(unreadable(projectId)).toEqual({ left: true, text: damaged });
    await api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'After' }], 'scene-1');
    expect(await names(api)).toEqual(['Bass', 'After']);
    expect(Object.values(stored())).toContain(damaged);

    expect((await api.binding.removeProject(projectId)).success).toBe(true);
    expect(Object.values(stored())).not.toContain(damaged);
  });
});

describe('a project that is not open, whose saved tracks cannot be read', () => {
  async function twoSongs() {
    const { projectId, saved } = await savedSong();
    const { api } = openPage(saved);
    await api.pluginHost.invoke(BASS, 'settings.set', ['kept', 1]);
    const other = await api.binding.newProject({ name: 'Other' });
    await api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'Other bass' }], 'scene-1');
    const key = `${TRACKS}::${projectId}`;
    const damaged = half(localStorage.getItem(key)!);
    return { projectId, otherId: other.projectId, key, damaged, saved: { ...stored(), [key]: damaged } };
  }

  it('opens with the same notice and refusals, and its text stays, also after a reload', async () => {
    const { projectId, otherId, key, damaged, saved } = await twoSongs();
    let { api, unreadable } = openPage(saved);
    expect(await api.binding.openProject(projectId)).toMatchObject({ success: true, projectId });
    for (const time of ['opened', 'reloaded']) {
      expect([time, unreadable(projectId)]).toEqual([time, { left: false, text: damaged }]);
      expect(await names(api)).toEqual([]);
      expect(await answer(api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'New' }], 'scene-1'))).toBe(PROJECT_UNREADABLE);
      expect(await answer(api.binding.saveProject())).toBe(PROJECT_UNREADABLE);
      expect(localStorage.getItem(key)).toBe(damaged);
      ({ api, unreadable } = openPage(stored()));
    }
    expect((await api.binding.openProject(otherId)).success).toBe(true);
    expect(await names(api)).toEqual(['Other bass']);
    expect(await api.pluginHost.invoke(BASS, 'settings.get', ['kept'])).toBe(1);
    expect(Object.values(stored()).filter((text) => text === damaged)).toHaveLength(1);
  });

  it('opens from a project that cannot be read either, and each keeps its own text', async () => {
    const { projectId, otherId, damaged, saved } = await twoSongs();
    const open = half(saved[TRACKS]);
    const { api, unreadable } = openPage({ ...saved, [TRACKS]: open });
    expect(unreadable(otherId)).toEqual({ left: false, text: open });
    expect((await api.binding.openProject(projectId)).success).toBe(true);
    expect(unreadable(projectId)).toEqual({ left: false, text: damaged });
    expect(Object.values(stored())).toContain(open);
  });
});

it('storage full: an app setting that was not kept says so', async () => {
  const { api } = openPage();
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('', 'QuotaExceededError'); });
  expect(await answer(api.store.set('appSettings', { a: 1 }))).toBe(STORAGE_FULL);
  expect(toasts.map((t) => t.message)).toEqual([STORAGE_FULL]);
  expect(await api.store.get('appSettings')).toBeNull();
});

it('storage full: each refused write says so in words, once on screen, and nothing changes', async () => {
  const { saved } = await savedSong();
  const { api } = openPage(saved);
  const [bass] = await api.pluginHost.invoke(BASS, 'getPluginTracks', [], 'scene-1') as Track[];
  const before = stored();
  const setItem = Storage.prototype.setItem;
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (/state/.test(key)) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  const writes: [string, () => Promise<unknown>][] = [
    ['scene level', () => api.scene.setLevel('scene-1', -3)],
    ['new track', () => api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'X' }], 'scene-1')],
    ['volume', () => api.pluginHost.invoke(BASS, 'setTrackVolume', [bass.id, 0.2], 'scene-1')],
    ['new scene', () => api.projectBinding.createScene('Three')],
    ['panel data', () => api.pluginHost.invoke(BASS, 'setSceneData', ['k', 'v'], 'scene-1')],
    ['save', () => api.binding.saveProject()],
    ['new project', () => api.binding.newProject({ name: 'Other' })],
  ];
  for (const [name, write] of writes) {
    toasts = [];
    expect([name, await answer(write())]).toEqual([name, STORAGE_FULL]);
    expect([name, toasts.map((t) => t.message)]).toEqual([name, [STORAGE_FULL]]);
  }
  expect(stored()).toEqual(before);
});

it('storage almost full: the note of an edit gives the song its room, and the edit is made', async () => {
  const { saved } = await savedSong();
  const size = (): number => Object.entries(stored()).reduce((sum, [key, value]) => sum + key.length + value.length, 0);
  const first = openPage(saved);
  expect((await first.api.projectBinding.createScene('Three')).success).toBe(true);
  const needed = size();
  localStorage.clear();
  const { api } = openPage(saved);
  const setItem = Storage.prototype.setItem;
  let refused = 0;
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    const more = key.length * Number(this.getItem(key) === null) + value.length - (this.getItem(key)?.length ?? 0);
    if (more > 0 && size() + more > needed + 20) { refused += 1; throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); }
    setItem.call(this, key, value);
  });
  toasts = [];
  expect((await api.projectBinding.createScene('Three')).success).toBe(true);
  expect(refused).toBe(1);
  expect(toasts).toEqual([]);
  expect(Object.values(stored()).some((value) => value.includes('Three'))).toBe(true);
});
