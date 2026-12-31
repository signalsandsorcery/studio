/** @jest-environment jsdom */
/**
 * One action writes several records of the browser's storage. The page can die after any of them. Each action is recorded once; then
 * the storage is rebuilt as it stood after its first write, after its second and so on, and Studio opens on it. Each song must be
 * there as it was before the action or as it is after it, never half of each. Only its name may be lost, and it is always in the list.
 */
interface Scene { id: string; display_name?: string; name?: string; length_bars?: number }
interface Reply { success: boolean; error?: string; projectId?: string }
interface Api {
  binding: {
    getState(): Promise<{ state: string }>;
    newProject(o: { name: string }): Promise<Reply>;
    openProject(id: string): Promise<Reply>;
    openProjectFile(): Promise<Reply>;
    saveProject(): Promise<Reply>;
    saveProjectAs(): Promise<Reply>;
    removeProject(id: string): Promise<Reply>;
  };
  projectBinding: {
    getCurrentProject(): Promise<{ success: boolean; project: { id: string; name: string; scenes: Scene[] } }>;
    createScene(name: string): Promise<Reply & { id: string }>;
    deleteScene(id: string): Promise<Reply>;
    duplicateScene(id: string): Promise<Reply>;
  };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
}
type Songs = Record<string, unknown>;
type Write = [key: string, value: string | null];

const SYNTH = '@signalsandsorcery/synth-generator';
const ANIMATE = '@signalsandsorcery/animate';

/** Studio as a new page finds it: every module is new, the storage is what it is. */
function open(stored: Record<string, string>): Api {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { loadBrowserShim } = require('./loadBrowserShim') as typeof import('./loadBrowserShim');
  return loadBrowserShim<Api>(() => { for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value); });
}

const storage = (): Record<string, string> => Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)!]));

const listed = (): { id: string; name: string }[] => {
  const key = Object.keys(localStorage).find((k) => k.endsWith('browser-projects'));
  return key ? JSON.parse(localStorage.getItem(key)!) as { id: string; name: string }[] : [];
};

/** What the musician finds: each song with its scenes, and each scene with its tracks and notes. */
async function songs(api: Api): Promise<Songs> {
  expect((await api.binding.getState()).state).toBe('BOUND_CONNECTED');
  const found: Songs = {};
  const read = async (): Promise<string> => {
    const { project } = await api.projectBinding.getCurrentProject();
    const stored = JSON.parse(localStorage.getItem(Object.keys(localStorage).find((key) => key.endsWith(`project_state::${project.id}`)) ?? '') ?? '{}') as
      { scenes?: Record<string, { animations?: { type: string; targets: string[] }[] }> };
    const scenes: unknown[] = [];
    for (const { id, length_bars } of project.scenes) {
      const tracks = await api.pluginHost.invoke(SYNTH, 'getPluginTracks', [], id) as { id: string; name: string }[];
      const parts: unknown[] = [];
      for (const { id: track, name } of tracks) parts.push([track, name, await api.pluginHost.invoke(SYNTH, 'readMidiNotes', [track], id)]);
      // An animation names the tracks it moves: in a copied scene the copies.
      const moved = (stored.scenes?.[id]?.animations ?? []).map(({ type, targets }) => [type, targets.map((target) => tracks.find((t) => t.id === target)?.name ?? 'no track here')]);
      scenes.push([id, length_bars, parts, moved]);
    }
    found[project.id] = [listed().find(({ id }) => id === project.id)?.name, scenes];
    return project.id;
  };
  const first = await read();
  for (const { id } of listed()) {
    if (id === first) continue;
    expect(await api.binding.openProject(id)).toMatchObject({ success: true });
    await read();
  }
  return found;
}

/** Two songs with two scenes and a track in each. The second is open. */
async function start(): Promise<{ api: Api; first: string; second: string; scene: string }> {
  const api = open({});
  const fill = async (name: string): Promise<{ id: string; scene: string }> => {
    expect(await api.binding.newProject({ name })).toMatchObject({ success: true });
    const { project } = await api.projectBinding.getCurrentProject();
    const other = await api.projectBinding.createScene('Chorus');
    for (const scene of [project.scenes[0]!.id, other.id]) {
      const { id } = await api.pluginHost.invoke(SYNTH, 'createTrack', [{ name: `${name} ${scene}` }], scene) as { id: string };
      await api.pluginHost.invoke(SYNTH, 'writeMidiClip', [id, { notes: [{ pitch: 60, velocity: 100, startBeat: 0, durationBeats: 1 }] }], scene);
    }
    return { id: project.id, scene: other.id };
  };
  const first = await fill('First');
  const second = await fill('Second');
  const [low] = await api.pluginHost.invoke(SYNTH, 'getPluginTracks', [], second.scene) as { id: string }[];
  await api.pluginHost.invoke(ANIMATE, 'setAnimation', [second.scene, {
    id: 'pump', type: 'duck', enabled: true, targets: [low!.id], listen: { sources: [], derive: 'ghost-eighths' }, params: { amount: 1 },
  }], second.scene);
  return { api, first: first.id, second: second.id, scene: second.scene };
}

const ACTIONS: Readonly<Record<string, (at: Awaited<ReturnType<typeof start>>) => Promise<unknown>>> = {
  'a new song': ({ api }) => api.binding.newProject({ name: 'Third' }),
  'another song is opened': ({ api, first }) => api.binding.openProject(first),
  'Save': ({ api }) => api.binding.saveProject(),
  'Save As': ({ api }) => api.binding.saveProjectAs(),
  'a song file is opened': ({ api }) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { buildSasplayZip } = require('../browserSasplayExport') as typeof import('../browserSasplayExport');
    const { bytes } = buildSasplayZip({
      projectId: 'web-file', projectName: 'From a file', bpm: 90, activeSceneId: 'one', scenes: [{ id: 'one', bars: 8 }, { id: 'two', bars: 2 }],
      tracks: ['one', 'two'].map((sceneId) => ({
        id: `track-${sceneId}`, pluginId: SYNTH, sceneId, name: `In ${sceneId}`, role: 'lead', contentType: 'midi', volume: 0.75, pan: 0, muted: false, soloed: false,
        midiClip: { notes: [{ pitch: 60, velocity: 100, startBeat: 0, durationBeats: 1 }] },
      })),
    });
    jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      Object.defineProperty(this, 'files', { value: [new File([bytes as BlobPart], 'song.sasplay')] });
      this.dispatchEvent(new Event('change'));
    });
    return api.binding.openProjectFile();
  },
  'the open song is removed': ({ api, second }) => api.binding.removeProject(second),
  'another song is removed': ({ api, first }) => api.binding.removeProject(first),
  'a new scene': ({ api }) => api.projectBinding.createScene('Bridge'),
  'a scene is deleted': ({ api, scene }) => api.projectBinding.deleteScene(scene),
  'a scene is copied': ({ api, scene }) => api.projectBinding.duplicateScene(scene),
  'a new track': async ({ api, scene }) => ({ success: true, track: await api.pluginHost.invoke(SYNTH, 'createTrack', [{ name: 'Lead' }], scene) }),
  'a track is copied': async ({ api, scene }) => {
    const [low] = await api.pluginHost.invoke(SYNTH, 'getPluginTracks', [], scene) as { id: string }[];
    return { success: true, track: await api.pluginHost.invoke(SYNTH, 'duplicateTrack', [low!.id], scene) };
  },
  'a track is brought from another scene': async ({ api, scene }) => {
    const { project } = await api.projectBinding.getCurrentProject();
    const from = project.scenes.find(({ id }) => id !== scene)!.id;
    const [low] = await api.pluginHost.invoke(SYNTH, 'getPluginTracks', [], from) as { id: string }[];
    return { success: true, track: await api.pluginHost.invoke(SYNTH, 'importTrack', [{ sourceSceneId: from, sourceTrackId: low!.id }], scene) };
  },
};

/**
 * Each writes the song once: there is no moment at which a part of it is stored. (A new scene is not one of them: a second
 * write takes it into the order that follows the scenes, and any read makes that order again if the page died before.)
 */
const AT_ONCE = ['a new track', 'a track is copied', 'a track is brought from another scene'];

describe('a page that dies between two writes', () => {
  beforeEach(() => { window.prompt = () => 'Copy'; });
  afterEach(() => jest.restoreAllMocks());

  it.each(Object.keys(ACTIONS))('%s: each song is as before or as after', async (name) => {
    const at = await start();
    await new Promise((resolve) => { setTimeout(resolve, 600); }); // no write of an earlier step is waiting
    const stood = storage();
    const writes: Write[] = [];
    const [set, remove] = [Storage.prototype.setItem, Storage.prototype.removeItem];
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) { set.call(this, key, value); writes.push([key, value]); });
    jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key: string) { remove.call(this, key); writes.push([key, null]); });
    expect(await ACTIONS[name]!(at)).toMatchObject({ success: true });
    await new Promise((resolve) => { setTimeout(resolve, 600); });
    jest.restoreAllMocks();
    const done = storage();

    const before = await songs(open(stood));
    const after = await songs(open(done));
    expect(JSON.stringify(before)).toContain('duck');
    expect(JSON.stringify(after)).not.toContain('no track here');
    const wrong: string[] = [];
    const now = { ...stood };
    for (const [i, [key, value]] of writes.entries()) {
      if (value === null) delete now[key]; else now[key] = value;
      const found = await songs(open(now));
      const label = `after write ${i + 1} of ${writes.length} (${key.replace(/^.*?sas/, 'sas')})`;
      for (const id of new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(found)])) {
        const is = JSON.stringify(found[id]);
        if (is === JSON.stringify(before[id]) || is === JSON.stringify(after[id])) continue;
        const whole = found[id] && JSON.stringify([((before[id] ?? after[id]) as unknown[] | undefined)?.[0], (found[id] as unknown[])[1]]);
        if ((found[id] as unknown[] | undefined)?.[0] === 'Recovered song' && whole === JSON.stringify(before[id] ?? after[id])) continue;
        wrong.push(`${label}: ${id} is ${is}`);
      }
    }
    const ofTheSong = writes.filter(([key]) => !/late-write|writer-revision/.test(key));
    if (AT_ONCE.includes(name)) expect(ofTheSong).toHaveLength(1); else expect(ofTheSong.length).toBeGreaterThan(1);
    expect(wrong).toEqual([]);
  }, 120_000);
});

describe('removing the open song when the next one cannot be opened', () => {
  // The song's own list, the pointer and the tracks of the next song: each of them can be refused by a full storage.
  it.each(['browser-projects', 'browser-active-project', 'web-plugin-state-v1'])('a refused write to %s leaves the song open, listed and whole', async (refused) => {
    const { second } = await start();
    await new Promise((resolve) => { setTimeout(resolve, 600); });
    const before = await songs(open(storage()));
    const again = open(storage());
    if ((await again.projectBinding.getCurrentProject()).project.id !== second) await again.binding.openProject(second);
    const set = Storage.prototype.setItem;
    let refusals = 0;
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.endsWith(refused) && refusals === 0) { refusals += 1; throw new DOMException('full', 'QuotaExceededError'); }
      set.call(this, key, value);
    });
    expect(await again.binding.removeProject(second)).toMatchObject({ success: false });
    expect(refusals).toBe(1);
    jest.restoreAllMocks();
    expect((await again.projectBinding.getCurrentProject()).project.id).toBe(second);
    expect(listed().map(({ id }) => id)).toContain(second);
    expect(await songs(again)).toEqual(before);
    expect(await songs(open(storage()))).toEqual(before);
  }, 60_000);
});

// A module: without this the names above are global for every other test.
export {};
