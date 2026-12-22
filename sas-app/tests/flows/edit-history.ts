import { expect, type Page } from '@playwright/test';

// One set of edit-history assertions for both hosts. The Web and Electron specs
// call these with their own page. Callers supply a profile with no user projects:
// every flow creates the projects it edits.

type Track = { id: string; name: string };
type Note = { pitch: number; startBeat: number; durationBeats: number; velocity: number };
type Edit = Promise<{ success: boolean }>;
type Project = {
  id: string;
  tempo: number;
  active_scene_id: string;
  scenes: { id: string; length_bars: number }[];
};

// Read the same project DTO as Electron's core adapter. engineState.getState()
// has different shapes on the two hosts and Web's tracks array is always empty.
export async function workstation(page: Page) {
  const host = await page.evaluateHandle(() => (window as unknown as { electronAPI: {
    binding: {
      newProject(options: { name: string }): Promise<{ success: boolean; projectId: string }>;
      openProject(id: string): Edit;
      removeProject(id: string): Edit;
    };
    projectBinding: {
      getCurrentProject(): Promise<{ success: boolean; project: Project }>;
      // Both hosts name the new scene `id`. Web also sends `sceneId`; do not read it here.
      createScene(name: string): Promise<{ success: boolean; id: string }>;
      switchActiveScene(id: string): Promise<boolean>;
      saveTempo(bpm: number): Edit;
    };
    pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[]): Promise<T> };
    scene: { setBars(id: string, bars: 2 | 4 | 8 | 16): Edit };
    undo: {
      canUndo(): Promise<boolean>;
      canRedo(): Promise<boolean>;
      undo(): Promise<{ ok: boolean }>;
      redo(): Promise<{ ok: boolean }>;
    };
  } }).electronAPI);
  const plugin = '@signalsandsorcery/drum-generator';
  const read = () => host.evaluate(async (api, plugin) => {
    const { success, project } = await api.projectBinding.getCurrentProject();
    if (!success) throw Error('Expected a bound project');
    const scene = project.scenes.find(s => s.id === project.active_scene_id);
    if (!scene) throw Error('Active scene missing');
    const tracks = await api.pluginHost.invoke<Track[]>(plugin, 'getPluginTracks', []);
    return {
      id: project.id, scene: scene.id, bars: scene.length_bars, bpm: project.tempo,
      tracks: tracks.map(({ id, name }) => ({ id, name })),
    };
  }, plugin);
  return {
    read,
    async create(name: string) {
      const created = await host.evaluate((api, name) => api.binding.newProject({ name }), name);
      expect(created.success).toBe(true);
      expect(created.projectId).toBeTruthy();
      const state = await read();
      expect(state).toMatchObject({ id: created.projectId, bars: 4, tracks: [] });
      return state;
    },
    async open(id: string) {
      expect(await host.evaluate((api, id) => api.binding.openProject(id), id)).toMatchObject({ success: true });
    },
    tryOpen: (id: string) => host.evaluate((api, id) => api.binding.openProject(id), id),
    removeProject: (id: string) => host.evaluate((api, id) => api.binding.removeProject(id), id),
    race: (first: string, second: string) => host.evaluate(async (api, [a, b]) =>
      Promise.all([api.binding.openProject(a), api.binding.openProject(b)]), [first, second]),
    async secondScene() {
      const scene = await host.evaluate(api => api.projectBinding.createScene('Answer'));
      expect(scene.success).toBe(true);
      expect(scene.id, 'createScene must name the new scene `id` on every host').toBeTruthy();
      expect(await host.evaluate((api, id) => api.projectBinding.switchActiveScene(id), scene.id)).toBe(true);
      return scene.id;
    },
    async add(name: string) {
      const track = await host.evaluate((api, { plugin, name }) =>
        api.pluginHost.invoke<Track>(plugin, 'createTrack', [{ name, role: 'kick' }]), { plugin, name });
      expect(track.id).toBeTruthy();
      return { id: track.id, name };
    },
    rename: (id: string, name: string) => host.evaluate((api, { plugin, id, name }) =>
      api.pluginHost.invoke(plugin, 'setTrackName', [id, name]), { plugin, id, name }),
    remove: (id: string) => host.evaluate((api, { plugin, id }) =>
      api.pluginHost.invoke(plugin, 'deleteTrack', [id]), { plugin, id }),
    write: (id: string, notes: Note[]) => host.evaluate((api, { plugin, id, notes }) =>
      api.pluginHost.invoke(plugin, 'writeMidiClip', [id, { notes }]), { plugin, id, notes }),
    notes: (id: string) => host.evaluate(async (api, { plugin, id }) => {
      // Electron groups notes by clip. Web returns the scene's track notes directly.
      type Midi = { clips: { notes: Note[] }[] } | { notes: Note[] };
      const midi = await api.pluginHost.invoke<Midi>(plugin, 'readMidiNotes', [id]);
      const notes = 'clips' in midi ? midi.clips.flatMap(clip => clip.notes) : midi.notes;
      return notes.map(({ pitch, startBeat, durationBeats, velocity }) => ({ pitch, startBeat, durationBeats, velocity }));
    }, { plugin, id }),
    async bars(id: string, bars: 2 | 4 | 8 | 16) {
      expect(await host.evaluate((api, args) => api.scene.setBars(args.id, args.bars), { id, bars }))
        .toMatchObject({ success: true });
    },
    async tempo(bpm: number) {
      expect(await host.evaluate((api, bpm) => api.projectBinding.saveTempo(bpm), bpm)).toMatchObject({ success: true });
    },
    history: () => host.evaluate(async api => ({
      undo: await api.undo.canUndo(), redo: await api.undo.canRedo(),
    })),
    step: (action: 'undo' | 'redo') => host.evaluate(async (api, action) => (await api.undo[action]()).ok, action),
  };
}

export async function sceneEditsUndoAndBranch(page: Page) {
  const app = await workstation(page);
  const a = await app.create('Verse');
  const kick = await app.add('Kick');
  expect(await app.read()).toEqual({ ...a, tracks: [kick] });
  await app.rename(kick.id, 'Low kick');
  const renamed = { ...a, tracks: [{ id: kick.id, name: 'Low kick' }] };
  expect(await app.read()).toEqual(renamed);

  await app.bars(a.scene, 8);
  const extended = { ...renamed, bars: 8 };
  expect(await app.read()).toEqual(extended);
  await app.tempo(137);
  expect(await app.read()).toEqual({ ...extended, bpm: 137 });
  expect(await app.step('undo')).toBe(true);
  expect(await app.read()).toEqual(extended);
  expect(await app.step('undo')).toBe(true);
  expect(await app.read()).toEqual(renamed);
  expect(await app.step('redo')).toBe(true);
  expect(await app.read()).toEqual(extended);
  expect(await app.history()).toEqual({ undo: true, redo: true });
  await app.bars(a.scene, 2);
  expect(await app.history()).toEqual({ undo: true, redo: false });
  expect(await app.step('redo')).toBe(false);
  expect(await app.read()).toEqual({ ...renamed, bars: 2 });

  const b = await app.create('Bridge');
  expect(b.id).not.toBe(a.id);
  const snare = await app.add('Snare');
  await app.bars(b.scene, 16);
  expect(await app.read()).toEqual({ ...b, tracks: [snare], bars: 16 });
  expect(await app.step('undo')).toBe(true);
  expect(await app.read()).toEqual({ ...b, tracks: [snare] });
}

async function switchingProjectsCannotStep(page: Page, action: 'undo' | 'redo') {
  const app = await workstation(page);
  const existing = action === 'redo' ? await app.create('Existing destination') : null;
  const a = await app.create('Source');
  await app.bars(a.scene, 8);
  await app.tempo(143);
  expect(await app.step('undo')).toBe(true);
  expect(await app.history()).toEqual({ undo: true, redo: true });
  const source = { ...a, bars: 8 };
  expect(await app.read()).toEqual(source);

  if (existing) await app.open(existing.id);
  const destination = existing ?? await app.create('New destination');
  expect(destination.id).not.toBe(a.id);
  expect(await app.read()).toEqual(destination);
  expect.soft(await app.history()).toEqual({ undo: false, redo: false });
  expect.soft(await app.step(action)).toBe(false);
  expect.soft(await app.read()).toEqual(destination);
  await app.open(a.id);
  expect(await app.read()).toEqual(source);
}

// Title → flow. Both hosts register every entry, so a case cannot exist on one host only.
export const editHistoryFlows: Record<string, (page: Page) => Promise<void>> = {
  'choosing the active project again preserves its latest MIDI and undo history': async page => {
    const app = await workstation(page);
    const a = await app.create('In progress');
    const track = await app.add('Latest take');
    const notes = [{ pitch: 42, startBeat: 0.25, durationBeats: 0.5, velocity: 90 }];
    await app.write(track.id, notes);
    await app.bars(a.scene, 8);
    await app.open(a.id);
    expect(await app.read()).toEqual({ ...a, bars: 8, tracks: [track] });
    expect(await app.notes(track.id)).toEqual(notes);
    expect(await app.step('undo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, tracks: [track] });
  },

  'track undo restores the clip in place without rolling back a later sibling edit': async page => {
    const app = await workstation(page);
    const a = await app.create('Overdub');
    const first = await app.add('First');
    const second = await app.add('Second');
    const notes = [{ pitch: 36, startBeat: 0.75, durationBeats: 0.125, velocity: 104 }];
    await app.write(first.id, notes);
    await app.remove(first.id);
    await app.write(second.id, [{ ...notes[0], pitch: 42 }]);
    expect(await app.step('undo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, tracks: [first, second] });
    expect(await app.notes(first.id)).toEqual(notes);
    expect(await app.notes(second.id)).toEqual([{ ...notes[0], pitch: 42 }]);
    expect(await app.step('redo')).toBe(true);
    expect(await app.notes(first.id)).toEqual([]);
    expect(await app.notes(second.id)).toEqual([{ ...notes[0], pitch: 42 }]);
  },

  'reopen immediately announces the saved second scene and reads its own notes': async page => {
    const app = await workstation(page);
    const first = await app.create('First song');
    await app.add('Verse');
    const saved = await app.secondScene();
    const track = await app.add('Chorus');
    const notes = [{ pitch: 38, startBeat: 1, durationBeats: 0.5, velocity: 81 }];
    await app.write(track.id, notes);
    await app.create('Another song');
    const event = await page.evaluateHandle(() => {
      const ids: string[] = [];
      window.addEventListener('newProjectSceneData', e => ids.push((e as CustomEvent).detail.activeSceneId));
      return ids;
    });
    await app.open(first.id);
    expect(await event.jsonValue()).toEqual([saved]);
    expect(await app.read()).toMatchObject({ id: first.id, scene: saved, tracks: [track] });
    expect(await app.notes(track.id)).toEqual(notes);
    await page.reload();
    await page.waitForFunction(() => 'electronAPI' in window);
    const restored = await workstation(page);
    expect(await restored.read()).toMatchObject({ id: first.id, scene: saved, tracks: [track] });
    expect(await restored.notes(track.id)).toEqual(notes);
  },

  'the most recent open wins and deleting it restores the other project, not its tracks': async page => {
    const app = await workstation(page);
    const a = await app.create('Song A');
    const kick = await app.add('Kick');
    const b = await app.create('Song B');
    const hat = await app.add('Hat');
    expect(await app.race(b.id, a.id)).toMatchObject([{ success: false }, { success: true }]);
    expect(await app.read()).toEqual({ ...a, tracks: [kick] });
    expect((await app.removeProject(a.id)).success).toBe(true);
    expect(await app.read()).toEqual({ ...b, tracks: [hat] });
    expect((await app.tryOpen(a.id)).success).toBe(false);
    expect(await app.read()).toEqual({ ...b, tracks: [hat] });
  },

  'reopening a project restores its own scene, track and MIDI clip': async page => {
    const app = await workstation(page);
    const a = await app.create('First rhythm');
    await app.bars(a.scene, 8);
    const kick = await app.add('Low kick');
    const first = [{ pitch: 36, startBeat: 0, durationBeats: 0.25, velocity: 105 }];
    await app.write(kick.id, first);
    const source = { ...a, bars: 8, tracks: [kick] };
    expect(await app.read()).toEqual(source);
    expect(await app.notes(kick.id)).toEqual(first);

    const b = await app.create('Second rhythm');
    expect(b.id).not.toBe(a.id);
    const snare = await app.add('High snare');
    const second = [{ pitch: 38, startBeat: 1.5, durationBeats: 0.5, velocity: 82 }];
    await app.write(snare.id, second);
    expect(await app.read()).toEqual({ ...b, tracks: [snare] });
    expect(await app.notes(snare.id)).toEqual(second);

    await app.open(a.id);
    const restored = await app.read();
    expect.soft(restored).toEqual(source);
    expect(restored.tracks).toHaveLength(1);
    expect(await app.notes(restored.tracks[0].id)).toEqual(first);
  },

  'undo restores the deleted track before undoing scene length': async page => {
    const app = await workstation(page);
    const a = await app.create('Delete and restore');
    const kick = await app.add('Deep kick');
    await app.bars(a.scene, 8);
    expect(await app.read()).toEqual({ ...a, bars: 8, tracks: [kick] });
    await app.remove(kick.id);
    expect(await app.read()).toEqual({ ...a, bars: 8 });
    expect(await app.step('undo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, bars: 8, tracks: [kick] });
    expect(await app.step('redo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, bars: 8 });
  },

  'switching projects cannot apply undo to an inactive document': page => switchingProjectsCannotStep(page, 'undo'),
  'switching projects cannot apply redo to an inactive document': page => switchingProjectsCannotStep(page, 'redo'),
};

// The host decides how its next track-store write is made to fail. The assertions
// are the same: a refused open keeps the current project, its history and its notes.
export async function refusedOpenKeepsCurrentProject(page: Page, failNextTrackStoreWrite: (page: Page) => Promise<void>) {
  const app = await workstation(page);
  const a = await app.create('Destination');
  const original = await app.add('Original');
  const b = await app.create('Source');
  const track = await app.add('Live take');
  const notes = [{ pitch: 42, startBeat: 0, durationBeats: 0.5, velocity: 101 }];
  await app.write(track.id, notes);
  await app.bars(b.scene, 8);
  await failNextTrackStoreWrite(page);
  expect((await app.tryOpen(a.id)).success).toBe(false);
  expect(await app.read()).toEqual({ ...b, tracks: [track], bars: 8 });
  expect(await app.notes(track.id)).toEqual(notes);
  expect(await app.step('undo')).toBe(true);
  await app.open(a.id);
  expect(await app.read()).toEqual({ ...a, tracks: [original] });
  await app.open(b.id);
  expect(await app.read()).toEqual({ ...b, tracks: [track] });
  expect(await app.notes(track.id)).toEqual(notes);
}
