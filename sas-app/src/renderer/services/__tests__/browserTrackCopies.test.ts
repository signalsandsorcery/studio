import { BrowserPluginStateStore, type BrowserPluginTrack } from '../browserPluginState';
import type { BrowserProjectState, BrowserSceneRecord } from '../browserProjectPersistence';
import { BrowserTrackCopies } from '../browserTrackCopies';

const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
const LOOPS = '@signalsandsorcery/loops';
type Clip = { notes: { pitch: number; startBeat: number }[]; endTime?: number };

function setup() {
  localStorage.clear();
  const store = new BrowserPluginStateStore();
  const scene = (id: string, more: Partial<BrowserSceneRecord> = {}): BrowserSceneRecord => ({ id, name: id.toUpperCase(), bars: 4, updatedAt: '', ...more });
  const scenes: Record<string, BrowserSceneRecord> = { a: scene('a'), b: scene('b') };
  const copied: BrowserPluginTrack[] = [];
  const copies = new BrowserTrackCopies({
    store, bpm: () => 120, project: () => ({ projectId: 'p', activeSceneId: 'b', scenes }) as unknown as BrowserProjectState,
    write: async apply => apply(), copied: t => void copied.push(t),
  });
  return {
    store, scenes, copied,
    add: (plugin: string, sceneId: string, name: string, role: string, clip?: object, more: object = {}) => {
      const track = store.addTrack(plugin, { name, role, sceneId, ...more });
      if (clip) store.save(plugin, `track:${track.id}:midi`, clip, sceneId);
      return track.id;
    },
    clip: (track: { id: string }, plugin = SYNTH) => store.get(plugin, `track:${track.id}:midi`, 'b') as Clip,
    call: <T>(plugin: string, method: string, arg?: unknown) => copies.invoke(plugin, method, [arg], 'b') as Promise<T>,
  };
}
type Listed = { sceneId: string; sameScene?: boolean; tracks: { name: string; importable: boolean; disabledReason?: string }[] }[];
const note = (pitch: number, startBeat: number): object => ({ pitch, startBeat, durationBeats: 1, velocity: 100 });

describe('importing a track', () => {
  it('offers a panel its own kind of track from the other scenes, with the reason when one does not fit', async () => {
    const { scenes, add, call } = setup();
    scenes.long = { ...scenes.a, id: 'long', name: 'Long', bars: 8 };
    scenes.a.key = { tonic: 'F#', mode: 'major' };
    add(SYNTH, 'a', 'Far', 'lead');
    add(SYNTH, 'long', 'Long one', 'lead');
    add(SYNTH, 'b', 'Mine', 'lead');
    add(DRUMS, 'a', 'Kick', 'kicks');
    add(LOOPS, 'a', 'Loop', 'loop', undefined, { contentType: 'sample' });
    expect(await call<Listed>(SYNTH, 'listImportableTracks')).toMatchObject([
      { sceneId: 'a', tracks: [{ name: 'Far', importable: false, disabledReason: expect.stringMatching(/^Key F# major isn't compatible with C major/) }] },
      { sceneId: 'long', tracks: [{ name: 'Long one', importable: false, disabledReason: 'Source is 8 bars but this scene is only 4' }] },
    ]);
    // Drums and loops have no key to clash.
    expect(await call<Listed>(DRUMS, 'listImportableTracks')).toMatchObject([{ sceneId: 'a', tracks: [{ name: 'Kick', importable: true }] }]);
    expect(await call<Listed>(LOOPS, 'listImportableTracks')).toMatchObject([{ sceneId: 'a', tracks: [{ name: 'Loop', importable: true }] }]);
  });

  it('offers the parts of the other panels in this scene, and never a melody to the drums', async () => {
    const { add, call } = setup();
    add(SYNTH, 'b', 'Lead', 'lead');
    add(BASS, 'b', 'Bass', 'bass');
    expect(await call<Listed>(BASS, 'listImportableTracks', { includeSameScene: true })).toMatchObject([
      { sceneId: 'b', sameScene: true, tracks: [{ name: 'Lead', importable: true }] },
    ]);
    // A synth part is a melody, whatever its role says.
    add(SYNTH, 'b', 'Thump', 'kicks');
    const [{ tracks }] = await call<Listed>(DRUMS, 'listImportableTracks', { includeSameScene: true });
    expect(tracks.map(t => t.importable)).toEqual([false, false, false]);
    expect(await call<Listed>(BASS, 'listImportableTracks')).toEqual([]);
  });

  it('copies the sound, the mix and the notes under a free name, once', async () => {
    const { store, copied, add, call, clip } = setup();
    const id = add(SYNTH, 'a', 'Lead', 'lead', { startTime: 0, endTime: 8, tempo: 120, notes: [note(60, 0)] }, { volume: 0.5, pan: -0.5, meta: { presetId: 'x' } });
    store.save(SYNTH, `track:${id}:prompt`, 'bright', 'a');
    add(SYNTH, 'b', 'Lead', 'lead');
    const handle = await call<{ id: string; name: string }>(SYNTH, 'importTrack', { sourceSceneId: 'a', sourceTrackId: id });
    expect(handle).toMatchObject({ name: 'Lead (imported)', role: 'lead' });
    expect(copied).toMatchObject([{ id: handle.id, sceneId: 'b', volume: 0.5, pan: -0.5, meta: { presetId: 'x', importedFrom: id } }]);
    expect(clip(handle).notes).toMatchObject([{ pitch: 60, startBeat: 0 }]);
    expect(await call(SYNTH, 'listSceneFamilyTracks', 'b')).toContainEqual({ dbId: handle.id, name: 'Lead (imported)', role: 'lead', prompt: 'bright' });
    expect(await call<Listed>(SYNTH, 'listImportableTracks')).toMatchObject([{ tracks: [{ importable: false, disabledReason: 'Already imported' }] }]);
  });

  it('repeats the notes of a shorter scene, unless the clip repeats by itself', async () => {
    const { scenes, add, call, clip } = setup();
    Object.assign(scenes.a, { bars: 2, timeSignature: '3/4' });
    Object.assign(scenes.b, { timeSignature: '3/4' });
    const take = async (clipIn: object): Promise<Clip> =>
      clip(await call(SYNTH, 'importTrack', { sourceSceneId: 'a', sourceTrackId: add(SYNTH, 'a', 'L', 'lead', clipIn) }));
    const starts = (c: Clip): number[] => c.notes.map(n => n.startBeat);
    const whole = await take({ startTime: 0, endTime: 3, tempo: 120, notes: [note(60, 0), note(62, 5)] });
    expect(starts(whole)).toEqual([0, 5, 6, 11]);
    expect(whole.endTime).toBe(6);
    expect(starts(await take({ notes: [note(60, 1)] }))).toEqual([1, 7]);
    const short = await take({ startTime: 0, endTime: 1.5, tempo: 120, notes: [note(60, 0)] });
    expect([starts(short), short.endTime]).toEqual([[0], 1.5]);
  });

  it('refuses what it cannot copy, and adds nothing', async () => {
    const { store, scenes, add, call } = setup();
    const id = add(SYNTH, 'a', 'Lead', 'lead');
    const ask = (sourceSceneId?: string, sourceTrackId?: string, plugin = SYNTH) => call(plugin, 'importTrack', { sourceSceneId, sourceTrackId });
    await expect(ask()).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(ask('a', 'gone')).rejects.toMatchObject({ code: 'TRACK_NOT_FOUND' });
    await expect(ask('a', id, BASS)).rejects.toMatchObject({ code: 'TRACK_NOT_FOUND' });
    scenes.a.key = { tonic: 'F#', mode: 'major' };
    await expect(ask('a', id)).rejects.toMatchObject({ code: 'VALIDATION_ERROR', details: { reason: 'IMPORT_BLOCKED' } });
    delete scenes.a.key;
    for (let i = 0; i < 16; i++) add(SYNTH, 'b', `T${i}`, 'lead');
    await expect(ask('a', id)).rejects.toMatchObject({ code: 'TRACK_LIMIT_EXCEEDED' });
    expect(store.listAllTracks()).toHaveLength(17);
  });

  it("reads another panel's notes in any scene", async () => {
    const { add, call } = setup();
    const id = add(SYNTH, 'a', 'Lead', 'lead', { notes: [note(60, 2)] });
    expect(await call(BASS, 'readImportableTrackMidi', id)).toMatchObject({ notes: [{ pitch: 60, startBeat: 2 }] });
    expect(await call(BASS, 'readImportableTrackMidi', 'gone')).toEqual({ notes: [] });
  });
});

it('says why there is nothing to export', async () => {
  const { add, call } = setup();
  expect(await call(SYNTH, 'exportTracksAsMidiBundle')).toEqual({ success: false, error: 'No tracks to export in the active scene' });
  add(SYNTH, 'b', 'Lead', 'lead');
  expect(await call(SYNTH, 'exportTracksAsMidiBundle')).toEqual({ success: false, error: 'No tracks contain MIDI data to export' });
});
