/** An edit that a page left noted is made by the next page as one Undo step, which takes back that edit and nothing else. */
interface Shim {
  binding: { newProject(arg: unknown): Promise<unknown> };
  loopProject: { updateSceneDisplayName(scene: string, name: string | null): Promise<unknown> };
  projectBinding: { getCurrentProject(): Promise<{ project: { scenes: { id: string; displayName?: string; name: string }[] } }> };
  pluginHost: { invoke(pluginId: string, method: string, args: unknown[], sceneId?: string): Promise<unknown> };
  undo: Record<'undo' | 'canUndo', () => Promise<unknown>>;
  noteEdit(path: string, args: unknown[]): () => void;
}
const BASS = '@signalsandsorcery/bass-generator';
const SCENE = 'scene-1';
const clip = (...pitches: number[]) => ({ startTime: 0, endTime: 8, tempo: 120, notes: pitches.map((pitch, i) => ({ pitch, startBeat: i, durationBeats: 1, velocity: 100 })) });

/** The page as a reload finds it: every module new, the storage as given. */
function openPage(saved: Record<string, string> = {}): Shim {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- a fresh module copy needs require
  const { loadBrowserShim } = require('./loadBrowserShim') as typeof import('./loadBrowserShim');
  return loadBrowserShim<Shim>(() => { for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value); });
}
const stored = (): Record<string, string> => Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)!]));

beforeEach(() => { for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined); });
afterEach(() => { jest.restoreAllMocks(); });

const song = async (): Promise<{ api: Shim; id: string }> => {
  const api = openPage();
  await api.binding.newProject({ name: 'Song' });
  const { id } = await api.pluginHost.invoke(BASS, 'createTrack', [{ name: 'Bass' }], SCENE) as { id: string };
  await api.pluginHost.invoke(BASS, 'writeMidiClip', [id, clip(40)], SCENE);
  await api.pluginHost.invoke(BASS, 'setTrackVolume', [id, 0.5], SCENE);
  await api.loopProject.updateSceneDisplayName(SCENE, 'Verse');
  return { api, id };
};
/** What the song says of all three. */
const now = async (api: Shim, id: string) => {
  const { project } = await api.projectBinding.getCurrentProject();
  const [track] = (await api.pluginHost.invoke(BASS, 'getPluginTracks', [], SCENE) as { id: string; volume: number }[]).filter((t) => t.id === id);
  const { clips } = await api.pluginHost.invoke(BASS, 'readMidiNotes', [id], SCENE) as { clips: { notes: { pitch: number }[] }[] };
  const [scene] = project.scenes;
  return { name: scene.displayName ?? scene.name, volume: track.volume, notes: clips.flatMap((c) => c.notes.map((n) => n.pitch)) };
};
const BEFORE = { name: 'Verse', volume: 0.5, notes: [40] };

it.each([
  ['a volume', 'pluginHost.invoke', (id: string) => [BASS, 'setTrackVolume', [id, 0.2], SCENE], { volume: 0.2 }],
  ['a drawn note', 'pluginHost.invoke', (id: string) => [BASS, 'writeMidiClip', [id, clip(40, 52)], SCENE], { notes: [40, 52] }],
  ['a scene name', 'loopProject.updateSceneDisplayName', () => [SCENE, 'Evening'], { name: 'Evening' }],
] as const)('%s that was only noted is there at the next opening, and one Undo takes back that alone', async (_what, path, args, changed) => {
  const { api, id } = await song();
  api.noteEdit(path, [...args(id)]);
  expect(await now(api, id)).toEqual(BEFORE);
  const next = openPage(stored());
  expect(await now(next, id)).toEqual({ ...BEFORE, ...changed });
  expect(await next.undo.undo()).toMatchObject({ ok: true });
  expect(await now(next, id)).toEqual(BEFORE);
  expect(await next.undo.canUndo()).toBe(false);
});

it('notes while something is typed or drawn add no Undo step: the call at the end is the one', async () => {
  const { api, id } = await song();
  for (const pitches of [[40, 50], [40, 51], [40, 52]]) api.noteEdit('pluginHost.invoke', [BASS, 'writeMidiClip', [id, clip(...pitches)], SCENE]);
  await api.pluginHost.invoke(BASS, 'writeMidiClip', [id, clip(40, 52)], SCENE);
  expect(await now(api, id)).toEqual({ ...BEFORE, notes: [40, 52] });
  await api.undo.undo();
  expect(await now(api, id)).toEqual(BEFORE);
  expect(Object.keys(localStorage).filter((key) => key.includes('late-write'))).toEqual([]);
});
