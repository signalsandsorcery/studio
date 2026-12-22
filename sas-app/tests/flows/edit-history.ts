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
      newProject(options: { name: string }): Promise<{ success: boolean; projectId: string; projectName: string }>;
      openProject(id: string): Edit;
      removeProject(id: string): Edit;
      listProjects(): Promise<{ success: boolean; projects: { id: string }[] }>;
    };
    projectBinding: {
      getCurrentProject(): Promise<{ success: boolean; project: Project }>;
      // Both hosts name the new scene `id`. Web also sends `sceneId`; do not read it here.
      createScene(name: string): Promise<{ success: boolean; id: string }>;
      switchActiveScene(id: string): Promise<boolean>;
      saveTempo(bpm: number): Edit;
    };
    // Desktop answers a refusal as a value under this key. Web rejects.
    pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string): Promise<unknown> };
    scene: { setBars(id: string, bars: 2 | 4 | 8 | 16): Edit };
    undo: {
      canUndo(): Promise<boolean>;
      canRedo(): Promise<boolean>;
      undo(): Promise<{ ok: boolean }>;
      redo(): Promise<{ ok: boolean }>;
    };
  } }).electronAPI);
  const plugin = '@signalsandsorcery/drum-generator';
  // Every plugin call names the document's active scene. Desktop otherwise uses the scene the
  // renderer last named, which is unset for a moment after a project opens; Web falls back by itself.
  const call = (method: string, args: unknown[]) => host.evaluate(async (api, { plugin, method, args }) => {
    const { success, project } = await api.projectBinding.getCurrentProject();
    if (!success) throw Error('Expected a bound project');
    const reply = await api.pluginHost.invoke(plugin, method, args, project.active_scene_id);
    const refusal = reply && typeof reply === 'object' && '__sasPluginError' in reply ? reply.__sasPluginError : null;
    if (refusal) throw Error(`${method} was refused: ${JSON.stringify(refusal)}`);
    return reply;
  }, { plugin, method, args });
  const isTrack = (value: unknown): value is Track => typeof value === 'object' && value !== null &&
    'id' in value && typeof value.id === 'string' && 'name' in value && typeof value.name === 'string';
  const isNote = (value: unknown): value is Note => typeof value === 'object' && value !== null &&
    'pitch' in value && 'startBeat' in value && 'durationBeats' in value && 'velocity' in value;
  const read = async () => {
    const { success, project } = await host.evaluate(api => api.projectBinding.getCurrentProject());
    if (!success) throw Error('Expected a bound project');
    const scene = project.scenes.find(s => s.id === project.active_scene_id);
    if (!scene) throw Error('Active scene missing');
    const tracks = await call('getPluginTracks', []);
    if (!Array.isArray(tracks) || !tracks.every(isTrack)) throw Error(`Unexpected track list: ${JSON.stringify(tracks)}`);
    return {
      id: project.id, scene: scene.id, bars: scene.length_bars, bpm: project.tempo,
      tracks: tracks.map(({ id, name }) => ({ id, name })),
    };
  };
  return {
    read,
    newProject: (name: string) => host.evaluate((api, name) => api.binding.newProject({ name }), name),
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
    /** The ids in the project list. */
    async listed() {
      const { success, projects } = await host.evaluate(api => api.binding.listProjects());
      expect(success).toBe(true);
      return projects.map(({ id }) => id);
    },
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
      const track = await call('createTrack', [{ name, role: 'kick' }]);
      if (!isTrack(track)) throw Error(`createTrack returned no track: ${JSON.stringify(track)}`);
      return { id: track.id, name };
    },
    rename: (id: string, name: string) => call('setTrackName', [id, name]),
    remove: (id: string) => call('deleteTrack', [id]),
    write: (id: string, notes: Note[]) => call('writeMidiClip', [id, { notes }]),
    async notes(id: string) {
      // Electron groups notes by clip. Web returns the scene's track notes directly.
      const midi = await call('readMidiNotes', [id]);
      const groups: unknown[] = typeof midi === 'object' && midi !== null && 'clips' in midi && Array.isArray(midi.clips)
        ? midi.clips.map((clip: unknown) => clip) : [midi];
      const notes = groups.flatMap(group => typeof group === 'object' && group !== null && 'notes' in group &&
        Array.isArray(group.notes) ? group.notes : []);
      if (!notes.every(isNote)) throw Error(`Unexpected notes: ${JSON.stringify(midi)}`);
      return notes.map(({ pitch, startBeat, durationBeats, velocity }) => ({ pitch, startBeat, durationBeats, velocity }));
    },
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

type StoredChord = string | { root: string; quality: string };
type Contract = { electronAPI: { projectBinding: {
  getCurrentProject(): Promise<{ project: { scenes: { id: string; chord_progression: { chords: StoredChord[] } | null }[] } }>;
  saveSceneContractPrompt(id: string, prompt: string): Edit;
  saveSceneChordProgression(params: { sceneId: string; chordProgression: {
    key: { tonic: string; mode: string }; chords: { root: string; quality: string; position: number }[];
  } }): Edit;
} } };
/** The scene's chords, one name per beat. Desktop stores them as objects, Web as text. */
const chords = (page: Page, sceneId: string): Promise<string[]> => page.evaluate(async id => {
  const { project } = await (window as unknown as Contract).electronAPI.projectBinding.getCurrentProject();
  const scene = project.scenes.find(s => s.id === id);
  if (!scene) throw Error('Missing scene');
  return (scene.chord_progression?.chords ?? []).map(c => typeof c === 'string' ? c : `${c.root}:${c.quality}`);
}, sceneId);
/** The write the composer makes with the chords it was given for a description. */
async function writeChords(page: Page, sceneId: string, names: string[]) {
  expect(await page.evaluate(({ sceneId, names }) => (window as unknown as Contract).electronAPI.projectBinding
    .saveSceneChordProgression({ sceneId, chordProgression: {
      key: { tonic: 'A', mode: 'minor' },
      chords: names.map((name, position) => ({ root: name.split(':')[0], quality: name.split(':')[1], position })),
    } }), { sceneId, names })).toMatchObject({ success: true });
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
  'a new project is ready when its creation replies: named, nothing to undo, and it takes an edit at once': async page => {
    const app = await workstation(page);
    const created = await app.newProject('Verse');
    expect(created.success).toBe(true);
    expect.soft(created.projectName, 'the new project takes the name it was given').toBe('Verse');
    expect.soft(await app.history(), 'creating a project is not an undoable edit').toEqual({ undo: false, redo: false });
    const before = await app.read();
    expect(before).toMatchObject({ id: created.projectId, bars: 4, tracks: [] });
    await app.bars(before.scene, 8);
    expect(await app.read()).toEqual({ ...before, bars: 8 });
    expect(await app.step('undo')).toBe(true);
    expect(await app.read()).toEqual(before);
    expect.soft(await app.history(), 'undoing the only edit leaves nothing to undo').toEqual({ undo: false, redo: true });
    // No wait between the creation reply and the first plugin call.
    const kick = await app.add('Kick');
    expect(await app.read()).toEqual({ ...before, tracks: [kick] });
  },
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

  // The musician's own controls, not the page API: the two buttons in the top bar must follow the history
  // whichever door made the edit. A button that stays grey after an edit hides a step that exists.
  'the Undo and Redo buttons follow the history: grey in a new project, lit by one edit, one click per step': async page => {
    const app = await workstation(page);
    const a = await app.create('Buttons');
    const undo = page.locator('button[aria-label^="Undo ("]');
    const redo = page.locator('button[aria-label^="Redo ("]');
    await expect(undo, 'a new project has nothing to undo').toBeDisabled();
    await expect(redo, 'a new project has nothing to redo').toBeDisabled();
    await app.tempo(142);
    await expect(undo, 'one edit lights Undo without a click anywhere else').toBeEnabled();
    await expect(redo).toBeDisabled();
    await undo.click();
    await expect.poll(async () => (await app.read()).bpm, { message: 'the click undoes the tempo' }).toBe(a.bpm);
    await expect(undo, 'the only step is undone').toBeDisabled();
    await expect(redo, 'the undone step can be redone').toBeEnabled();
    await redo.click();
    await expect.poll(async () => (await app.read()).bpm, { message: 'the click redoes the tempo' }).toBe(142);
    await expect(undo).toBeEnabled();
    await expect(redo).toBeDisabled();
  },

  // One step per edit, as in any DAW (D-1013): a new track, its name and its notes are three steps, not one.
  'adding a track, naming it and writing its notes are one undo step each, and redo replays them in order': async page => {
    const app = await workstation(page);
    const a = await app.create('Steps');
    const lead = await app.add('Lead');
    await app.rename(lead.id, 'Hook');
    const notes = [{ pitch: 36, startBeat: 0, durationBeats: 1, velocity: 90 }];
    await app.write(lead.id, notes);
    const named = { ...a, tracks: [{ id: lead.id, name: 'Hook' }] };
    expect(await app.read()).toEqual(named);
    expect(await app.notes(lead.id)).toEqual(notes);
    // Newest first: the notes, then the name, then the track itself.
    expect(await app.step('undo')).toBe(true);
    expect(await app.read()).toEqual(named);
    expect(await app.notes(lead.id)).toEqual([]);
    expect(await app.step('undo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, tracks: [lead] });
    expect(await app.step('undo')).toBe(true);
    expect(await app.read()).toEqual(a);
    expect(await app.history()).toEqual({ undo: false, redo: true });
    // Redo replays the three edits in the order they were made; the track comes back as itself.
    expect(await app.step('redo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, tracks: [lead] });
    expect(await app.step('redo')).toBe(true);
    expect(await app.read()).toEqual(named);
    expect(await app.notes(lead.id)).toEqual([]);
    expect(await app.step('redo')).toBe(true);
    expect(await app.notes(lead.id)).toEqual(notes);
    expect(await app.history()).toEqual({ undo: true, redo: false });
  },

  // Undo is linear, as in any DAW and as Desktop has it (D-1013): each edit is one step, newest first. Web used
  // to record only the delete, so one Undo brought the track back and left a later note write standing.
  'undo steps back one edit at a time: the later note write, then the deleted track returns in place with its notes': async page => {
    const app = await workstation(page);
    const a = await app.create('Overdub');
    const first = await app.add('First');
    const second = await app.add('Second');
    const notes = [{ pitch: 36, startBeat: 0.75, durationBeats: 0.125, velocity: 104 }];
    const later = [{ ...notes[0], pitch: 42 }];
    await app.write(first.id, notes);
    await app.remove(first.id);
    await app.write(second.id, later);
    // Newest first: the note write on the sibling track.
    expect(await app.step('undo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, tracks: [second] });
    expect(await app.notes(second.id)).toEqual([]);
    // Then the delete: the track is back where it was, with its notes.
    expect(await app.step('undo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, tracks: [first, second] });
    expect(await app.notes(first.id)).toEqual(notes);
    expect(await app.notes(second.id)).toEqual([]);
    // Redo replays the two edits in the order they were made.
    expect(await app.step('redo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, tracks: [second] });
    expect(await app.step('redo')).toBe(true);
    expect(await app.read()).toEqual({ ...a, tracks: [second] });
    expect(await app.notes(second.id)).toEqual(later);
  },

  'reopen shows the saved second scene, never another one on the way, and reads its own notes': async page => {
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
    // What both hosts must show is the document: the saved scene with its track. The window event is how the Web
    // build announces it, and Desktop sends none; where it is sent, it must never name another scene on the way.
    expect(await app.read()).toMatchObject({ id: first.id, scene: saved, tracks: [track] });
    const announced: string[] = await event.jsonValue();
    expect(announced.filter(id => id !== saved)).toEqual([]);
    expect(await app.notes(track.id)).toEqual(notes);
    await page.reload();
    await page.waitForFunction(() => 'electronAPI' in window);
    const restored = await workstation(page);
    expect(await restored.read()).toMatchObject({ id: first.id, scene: saved, tracks: [track] });
    expect(await restored.notes(track.id)).toEqual(notes);
  },

  'two opens at once: exactly one opens and it is the one shown': async page => {
    const app = await workstation(page);
    const a = await app.create('Song A');
    const kick = await app.add('Kick');
    const b = await app.create('Song B');
    const hat = await app.add('Hat');
    // Which of two simultaneous opens wins is the host's choice (Desktop keeps the first, Web the last). The rule
    // for both: exactly one succeeds, and the project shown is that one, whole, with its own tracks.
    const results = await app.race(b.id, a.id);
    expect(results.filter(result => result.success)).toHaveLength(1);
    expect(await app.read()).toEqual(results[0].success ? { ...b, tracks: [hat] } : { ...a, tracks: [kick] });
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

  'a new scene length keeps the tracks, clears the chords and says so; chords can be written again, and undo restores all': async page => {
    const app = await workstation(page);
    const a = await app.create('Longer verse');
    // Described before it gets tracks, as a musician works.
    expect(await page.evaluate(id => (window as unknown as Contract).electronAPI.projectBinding
      .saveSceneContractPrompt(id, 'dark minor groove'), a.scene)).toMatchObject({ success: true });
    const first = ['A:min', 'F:maj', 'C:maj', 'G:maj'].flatMap(chord => Array<string>(4).fill(chord));
    await writeChords(page, a.scene, first);
    const kick = await app.add('Deep kick');
    const beat = [{ pitch: 36, startBeat: 0, durationBeats: 0.25, velocity: 110 }];
    await app.write(kick.id, beat);
    // Made through the host's API, so the page shows it only after a reload.
    await page.reload();
    const eight = page.getByTestId('scene-bars-option-8');
    await expect(page.getByTestId('scene-bars-option-4')).toHaveAttribute('aria-pressed', 'true');
    const description = page.getByTestId('contract-description-input');
    await expect(description, 'Tracks and chords lock the description').toBeDisabled();
    const again = await workstation(page);
    expect(await chords(page, a.scene)).toEqual(first);

    await eight.click();
    await expect(page.getByText('Chords cleared for the new length. Undo brings them back.')).toBeVisible();
    await expect(eight).toHaveAttribute('aria-pressed', 'true');
    const longer = { ...a, bars: 8, tracks: [kick] };
    expect(await again.read()).toEqual(longer);
    expect(await again.notes(kick.id)).toEqual(beat);
    expect(await chords(page, a.scene)).toEqual([]);

    // Without chords the scene can be described again, with its track in place.
    await expect(description).toBeEnabled();
    const second = ['D:min', 'A:maj'].flatMap(chord => Array<string>(16).fill(chord));
    await writeChords(page, a.scene, second);
    expect(await chords(page, a.scene)).toEqual(second);
    expect(await again.read()).toEqual(longer);

    expect(await again.step('undo')).toBe(true);
    expect(await chords(page, a.scene)).toEqual([]);
    expect(await again.read()).toEqual(longer);
    expect(await again.step('undo')).toBe(true);
    expect(await again.read()).toEqual({ ...longer, bars: 4 });
    expect(await chords(page, a.scene), 'One undo restores the length and the chords').toEqual(first);
    expect(await again.notes(kick.id)).toEqual(beat);
  },

  'switching projects cannot apply undo to an inactive document': page => switchingProjectsCannotStep(page, 'undo'),
  'switching projects cannot apply redo to an inactive document': page => switchingProjectsCannotStep(page, 'redo'),
};

// The host decides how its next track-store write is made to fail. The assertions
// are the same: a refused open keeps the current project, its history and its notes.
/**
 * A description saved through the page API shows in the Contract input at once: no scene switch and no reload.
 * What the musician is typing is theirs: another edit of the project leaves it, and only a newly saved
 * description replaces it.
 */
export async function savedDescriptionShowsInTheInput(page: Page) {
  const app = await workstation(page);
  // A new project: no tracks, so the description is free to change, and nothing described yet.
  const { scene } = await app.create('Described');
  const description = page.getByTestId('contract-description-input');
  // The page has followed to the new project: the input does not keep the description of the project before.
  await expect(description).toHaveValue('');
  await expect(description).toBeEnabled();
  const save = (prompt: string) => page.evaluate(({ id, prompt }) => (window as unknown as Contract).electronAPI
    .projectBinding.saveSceneContractPrompt(id, prompt), { id: scene, prompt });

  expect(await save('dark minor groove')).toMatchObject({ success: true });
  await expect(description).toHaveValue('dark minor groove');

  await description.fill('dark minor groove, slower');
  // Another edit through the API. Once the page shows it, the project has been read again.
  await app.tempo(133);
  await expect(page.getByTestId('bpm-display').first()).toHaveAttribute('data-bpm', '133');
  await expect(description).toHaveValue('dark minor groove, slower');

  expect(await save('bright major')).toMatchObject({ success: true });
  await expect(description).toHaveValue('bright major');
  // The same description saved again changes nothing, so a correction typed since then stays.
  await description.fill('bright major, faster');
  expect(await save('bright major')).toMatchObject({ success: true });
  await app.tempo(134);
  await expect(page.getByTestId('bpm-display').first()).toHaveAttribute('data-bpm', '134');
  await expect(description).toHaveValue('bright major, faster');
}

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

/**
 * Removing the open project is a different operation on each host, by ruling (Mac A, 2026-12-22).
 * - `from-list` (Desktop): the project leaves the list and nothing else changes. It stays open with its tracks, its
 *   package stays on disk, and opening it again lists it again.
 * - `deletes` (Web): the project is deleted. The other project is shown with its own tracks, never the deleted one's,
 *   and the deleted project cannot be opened.
 */
export type ProjectRemoval =
  | {
    removal: 'from-list';
    onDisk(id: string): Promise<boolean> | boolean;
    /** Another door to the same removal (Desktop's agent tool). Without it the flow uses the page API, as the list's control does. */
    remove?(id: string): Promise<void>;
  }
  | { removal: 'deletes' };

export async function removingTheOpenProject(page: Page, host: ProjectRemoval) {
  const app = await workstation(page);
  const a = await app.create('Song A');
  const kick = await app.add('Kick');
  const b = await app.create('Song B');
  const hat = await app.add('Hat');
  const open = { ...b, tracks: [hat] };
  const other = { ...a, tracks: [kick] };
  expect(await app.read()).toEqual(open);
  expect(await app.listed(), 'both projects are listed').toEqual(expect.arrayContaining([a.id, b.id]));

  if (host.removal === 'from-list' && host.remove) await host.remove(b.id);
  else expect((await app.removeProject(b.id)).success).toBe(true);
  expect(await app.listed(), 'the list no longer has the removed project').not.toContain(b.id);
  expect(await app.listed(), 'the other project is still listed').toContain(a.id);
  if (host.removal === 'from-list') {
    expect(await app.read(), 'the removed project is still the open one, with its own tracks').toEqual(open);
    expect(await host.onDisk(b.id), 'its package is still on disk').toBe(true);
    await app.open(b.id);
    expect(await app.listed(), 'opening it again lists it again').toContain(b.id);
    expect(await app.read(), 'and it is whole').toEqual(open);
  } else {
    expect(await app.read(), 'the other project is shown with its own tracks').toEqual(other);
    expect((await app.tryOpen(b.id)).success, 'the deleted project cannot be opened').toBe(false);
    expect(await app.read(), 'and the other project is still shown').toEqual(other);
  }
}
