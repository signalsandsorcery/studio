/**
 * What a musician does in the Mix Assets panel, and what is then on the page and in the scene. The host below keeps
 * tracks, clips, samples, presets and mutes like the app's, so a test asks what plays, not which call was made.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PluginHost, PluginSceneContext, PluginUIProps } from '@signalsandsorcery/plugin-sdk';
import { MixAssetsPanel } from '../../MixAssetsPanel';

/** What the app keeps of a value. */
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type Note = { pitch: number; startBeat: number; durationBeats: number };
interface Track { id: string; dbId: string; name: string; scene: string; sound: string | null; restored?: boolean; notes: Note[]; muted: boolean; group?: string }

/** Seconds a file lasts, by its name; two seconds for any other. */
const LASTS: Record<string, number> = { 'long.wav': 30 };
const file = (folder: string, name: string) => `/pack/${folder}/${name}.wav`;

class Studio {
  scene = 'verse';
  bpm = 120;
  bars = 4;
  files: string[] = [file('impact', 'boom'), file('impact', 'crash'), file('riser', 'up'), file('zap', 'pew'), file('zap', 'zip')];
  presets = ['Stab A', 'Stab B'];
  tracks: Track[] = [];
  data: Record<string, Record<string, unknown>> = { verse: {} };
  project: Record<string, unknown> = {};
  toasts: string[] = [];
  previews: string | null = null;
  editors: string[] = [];
  answer = true;
  picked: string[] | null = null;
  bass: Note[] | null = null;
  refuse = new Set<string>();
  private made = 0;
  private agents = new Set<() => void>();
  private rows = new Set<(id: string, state: { muted: boolean; waiting?: boolean }) => void>();
  private rounds = 0;

  private find(id: string): Track {
    const t = this.tracks.find((one) => one.id === id);
    if (!t) throw new Error(`no track ${id}`);
    return t;
  }
  private may(what: string): void {
    if (this.refuse.has(what)) throw new Error(`${what} refused`);
  }
  put(name: string, scene = this.scene): Track {
    const n = ++this.made;
    const t: Track = { id: `eng-${n}`, dbId: `db-${n}`, name, scene, sound: null, notes: [], muted: false };
    this.tracks.push(t);
    return t;
  }
  readonly host = {
    getMusicalContext: async () => {
      this.may('context');
      return { bpm: this.bpm, bars: this.bars, timeSignature: '4/4', key: 'D', mode: 'minor', chordProgression: [] };
    },
    adoptSceneTracks: async () => [],
    getPluginTracks: async () => this.tracks.filter((t) => t.scene === this.scene).map(({ id, dbId, name }) => ({ id, dbId, name })),
    getAllSceneData: async (scene: string) => copy(this.data[scene] ?? {}),
    setSceneData: async (scene: string, key: string, value: unknown) => { (this.data[scene] ??= {})[key] = copy(value); },
    deleteSceneData: async (scene: string, key: string) => { delete this.data[scene]?.[key]; },
    getProjectData: async (key: string) => copy(this.project[key] ?? null),
    setProjectData: async (key: string, value: unknown) => { this.project[key] = copy(value); },
    getSamplePackRoot: async () => (this.files.length > 0 ? '/pack' : null),
    getUserSampleRoots: async () => [],
    listAudioFiles: async () => this.files,
    getAudioFileInfo: async (path: string) => ({ durationSeconds: LASTS[path.split('/').pop()!] ?? 2 }),
    createTrack: async ({ name }: { name: string }) => { this.may('createTrack'); const { id, dbId } = this.put(name); return { id, dbId, name }; },
    deleteTrack: async (id: string) => { this.may('deleteTrack'); this.tracks = this.tracks.filter((t) => t !== this.find(id)); },
    setTrackRole: async () => undefined,
    setTrackDrumKit: async (id: string, kit: { samplePath: string; restore?: boolean }) => { this.may('drumKit'); Object.assign(this.find(id), { sound: kit.samplePath, restored: kit.restore === true }); },
    writeMidiClip: async (id: string, clip: { notes: Note[] }) => { this.may('clip'); this.find(id).notes = clip.notes; },
    setTrackMute: async (id: string, muted: boolean) => { this.may('mute'); this.find(id).muted = muted; },
    getTrackInfo: async (id: string) => this.state(this.find(id)),
    groupTrackAlternatives: async (ids: string[]) => {
      const group = ids.map((id) => this.find(id).group).find(Boolean) ?? `group-${ids[0]}`;
      for (const id of ids) this.find(id).group = group;
    },
    shufflePreset: async (id: string, exclude: string[]) => {
      if (this.find(id).sound === 'My rompler') throw new Error('Preset shuffle applies to Surge XT only');
      const left = this.presets.filter((p) => !exclude.includes(p));
      if (left.length === 0) throw new Error('No presets available');
      this.find(id).sound = left[0];
      return { presetName: left[0] };
    },
    listSceneTracks: async () => (this.bass ? [{ dbId: 'bass', role: 'bass', hasMidi: true }] : []),
    readImportableTrackMidi: async () => ({ clips: [{ notes: this.bass }] }),
    previewSample: async (path: string) => { this.may('preview'); this.previews = path; },
    stopPreview: async () => { this.previews = null; },
    showOpenDialog: async () => this.picked,
    importFile: async (path: string, name: string) => { this.may('importFile'); return `/project/${name}|from ${path}`; },
    confirmAction: async () => this.answer,
    showToast: (_kind: string, _title: string, words: string) => { this.toasts.push(words); },
    getAvailableInstruments: async () => [
      { pluginId: 'rompler', name: 'My rompler', manufacturer: 'M', type: 'VST3', missing: false },
      { pluginId: 'gone', name: 'Gone synth', manufacturer: 'M', type: 'VST3', missing: true },
    ],
    getTrackInstrument: async () => null,
    setTrackInstrument: async (id: string) => { this.may('setTrackInstrument'); this.find(id).sound = 'My rompler'; },
    showInstrumentEditor: async (id: string) => { this.editors.push(id); },
    getTrackExternalFx: async () => [],
    getAvailableFx: async () => [],
    isAnySoloActive: async () => false,
    onTrackStateChange: (fn: (id: string, state: { muted: boolean; waiting?: boolean }) => void) => { this.rows.add(fn); return () => this.rows.delete(fn); },
    onAfterAgentMutation: (fn: () => void) => { this.agents.add(fn); return () => this.agents.delete(fn); },
  } as unknown as PluginHost;

  /** Another alternative has the turn. The host's own doing: no mute, and nothing written. */
  private waits(t: Track): boolean {
    const group = this.tracks.filter((one) => t.group && one.group === t.group && !one.muted);
    return group.length > 1 && group[this.rounds % group.length] !== t;
  }
  private state(t: Track): { muted: boolean; waiting?: boolean } { return { muted: t.muted, ...(t.group ? { waiting: this.waits(t) } : {}) }; }
  /** The scene goes round once more. */
  round(): void { this.rounds++; for (const t of this.tracks) for (const fn of [...this.rows]) fn(t.id, this.state(t)); }
  agentWasHere(): void { for (const fn of [...this.agents]) fn(); }
  track(name: string, scene = this.scene): Track { return this.tracks.find((t) => t.name === name && t.scene === scene)!; }
  /** The tracks of the scene that sound: a sound, notes, no mute, and their turn. */
  heard(): string[] { return this.tracks.filter((t) => t.scene === this.scene && t.sound && t.notes.length > 0 && !t.muted && !this.waits(t)).map((t) => t.name); }
}

const row = (name: string) => screen.getByTestId(`mix-asset-row-${name}`);
const press = (name: string, button: string) => fireEvent.click(within(row(name)).getByRole('button', { name: button }));
const idle = (name: string) => waitFor(() => expect(within(row(name)).getByRole('button', { name: '🎲' })).toBeEnabled());
const context = (s: Studio) => ({ bpm: s.bpm, bars: s.bars, hasContract: true, chords: [] }) as unknown as PluginSceneContext;
const props = (s: Studio, activeSceneId: string | null = s.scene) => ({ host: s.host, activeSceneId, sceneContext: context(s) }) as unknown as PluginUIProps;
const page = (s: Studio) => <MixAssetsPanel {...props(s)} />;

async function open(s = new Studio()) {
  const view = render(page(s));
  await waitFor(() => expect(screen.getByTestId('mix-assets-add-hit')).toBeInTheDocument());
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return { s, again: () => view.rerender(page(s)), close: () => view.unmount() };
}
async function add(kind: 'hit' | 'riser' | 'shot', name: string, how: 'From library' | 'Import audio…' = 'From library') {
  fireEvent.click(screen.getByTestId(`mix-assets-add-${kind}`));
  fireEvent.click(screen.getByRole('button', { name: how }));
  await screen.findByTestId(`mix-asset-row-${name}`);
}
async function addMidi(kind: 'hit' | 'riser' | 'shot', name: string) {
  fireEvent.click(screen.getByTestId(`mix-assets-add-midi-${kind}`));
  await screen.findByTestId(`mix-asset-row-${name}`);
}

let warn: jest.SpyInstance;
beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => warn.mockRestore());

describe('adding a sound from the library', () => {
  it('a hit plays on the first beat, and its row names the sample', async () => {
    const { s } = await open();
    await add('hit', 'Hit 1');
    expect(s.track('Hit 1').notes).toMatchObject([{ startBeat: 0 }]);
    expect(row('Hit 1')).toHaveTextContent(s.track('Hit 1').sound!.split('/').pop()!);
    await waitFor(() => expect(s.heard()).toEqual(['Hit 1']));
  });

  it('a hit in a scene of 16 bars plays again in the middle', async () => {
    const s = new Studio();
    s.bars = 16;
    await open(s);
    await add('hit', 'Hit 1');
    expect(s.track('Hit 1').notes.map((n) => n.startBeat)).toEqual([0, 32]);
  });

  it('a riser ends with the scene', async () => {
    const { s } = await open();
    await add('riser', 'Riser 1');
    expect(s.track('Riser 1').notes).toMatchObject([{ startBeat: 12, durationBeats: 4 }]); // 2 s before the end of 8 s
    expect(row('Riser 1')).not.toHaveTextContent('too long');
  });

  it('a riser that fits is taken before one that is too long; with no other the row says so', async () => {
    const s = new Studio();
    s.files = [file('riser', 'long'), file('riser', 'up')];
    await open(s);
    await add('riser', 'Riser 1');
    expect(s.track('Riser 1').sound).toBe(file('riser', 'up'));
    await add('riser', 'Riser 2');
    expect(s.track('Riser 2').notes).toMatchObject([{ startBeat: 0 }]);
    expect(row('Riser 2')).toHaveTextContent('too long');
  });

  it('a file of your own is copied into the project and played; a closed dialog adds nothing', async () => {
    const { s } = await open();
    fireEvent.click(screen.getByTestId('mix-assets-add-shot'));
    fireEvent.click(screen.getByRole('button', { name: 'Import audio…' }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(s.tracks).toEqual([]);
    s.picked = ['C:\\Sounds\\mine.wav'];
    await add('shot', 'Shot 1', 'Import audio…');
    expect(s.track('Shot 1').sound).toMatch(/^\/project\/\d+-mine\.wav/);
  });

  it('the menu closes without adding', async () => {
    const { s } = await open();
    fireEvent.click(screen.getByTestId('mix-assets-add-hit'));
    fireEvent.click(screen.getByRole('button', { name: '✕' }));
    expect(screen.getByTestId('mix-assets-add-hit')).toBeInTheDocument();
    expect(s.tracks).toEqual([]);
  });

  it('with no library the panel says so, and a new row says it has no sample', async () => {
    const s = new Studio();
    s.files = [];
    await open(s);
    expect(await screen.findByText(/No one-shot library found/)).toBeInTheDocument();
    await add('hit', 'Hit 1');
    expect(row('Hit 1')).toHaveTextContent('no sample');
    expect(s.toasts.join()).toContain('No samples available');
    expect(within(row('Hit 1')).getByRole('button', { name: '▶' })).toBeDisabled();
  });

  it('a library with fewer samples than rows still gives each row a sound', async () => {
    const { s } = await open();
    await add('riser', 'Riser 1');
    await add('riser', 'Riser 2');
    expect(s.track('Riser 2').sound).toBe(file('riser', 'up'));
    expect(s.toasts).toEqual([]);
  });

  it('a track the app refuses is told, and no row appears', async () => {
    const { s } = await open();
    s.refuse.add('createTrack');
    fireEvent.click(screen.getByTestId('mix-assets-add-hit'));
    fireEvent.click(screen.getByRole('button', { name: 'From library' }));
    await waitFor(() => expect(s.toasts).toEqual(['createTrack refused']));
    expect(screen.queryByTestId('mix-asset-row-Hit 1')).toBeNull();
  });

  it.each(['drumKit', 'clip'])('a sound the app refuses (%s) is told and leaves no silent track behind', async (what) => {
    const { s } = await open();
    s.refuse.add(what);
    fireEvent.click(screen.getByTestId('mix-assets-add-hit'));
    fireEvent.click(screen.getByRole('button', { name: 'From library' }));
    await waitFor(() => expect(s.toasts).toEqual([`${what} refused`]));
    expect(s.tracks).toEqual([]);
    expect(Object.keys(s.data.verse).filter((key) => key.includes('db-1'))).toEqual([]);
  });

  it('a note track the app refuses to write leaves none behind', async () => {
    const { s } = await open();
    s.refuse.add('clip');
    fireEvent.click(screen.getByTestId('mix-assets-add-midi-shot'));
    await waitFor(() => expect(s.toasts).toEqual(['clip refused']));
    expect(s.tracks).toEqual([]);
  });
});

describe('one sound of a kind at a time', () => {
  const marked = (...names: string[]) => names.filter((name) => row(name).textContent!.includes('●'));

  it('a new hit has another sample; the two take turns as the scene goes round, and no mute is written for it', async () => {
    const { s } = await open();
    await add('hit', 'Hit 1');
    await add('hit', 'Hit 2');
    await addMidi('hit', 'MIDI Hit 1');
    await add('riser', 'Riser 1');
    expect(s.track('Hit 2').sound).not.toBe(s.track('Hit 1').sound);
    const names = ['Hit 1', 'Hit 2', 'MIDI Hit 1', 'Riser 1'];
    for (const turn of ['Hit 2', 'MIDI Hit 1', 'Hit 1']) {
      act(() => s.round());
      expect(s.heard()).toEqual(expect.arrayContaining([turn, 'Riser 1']));
      expect([s.heard().length, marked(...names).sort()]).toEqual([2, s.heard().sort()]);
    }
    expect(s.tracks.filter((t) => t.muted)).toEqual([]);
  });

  it('two quick presses make two rows, each with a number of its own', async () => {
    const { s } = await open();
    fireEvent.click(screen.getByTestId('mix-assets-add-midi-hit'));
    fireEvent.click(screen.getByTestId('mix-assets-add-midi-hit'));
    await screen.findByTestId('mix-asset-row-MIDI Hit 2');
    expect(s.tracks.map((t) => t.name)).toEqual(['MIDI Hit 1', 'MIDI Hit 2']);
    await waitFor(() => expect(s.track('MIDI Hit 2').group).toBe(s.track('MIDI Hit 1').group));
    expect(s.track('MIDI Hit 1').group).toBeTruthy();
  });

  it('a project in which the panel muted the rows that waited has them as alternatives, once', async () => {
    const { s, close } = await open();
    await add('hit', 'Hit 1');
    await add('hit', 'Hit 2');
    close();
    Object.assign(s.track('Hit 1'), { group: undefined, muted: true });
    s.track('Hit 2').group = undefined;
    s.data.verse.roundRobin = { hit: s.track('Hit 2').dbId };
    s.agentWasHere();
    await open(s);
    await waitFor(() => expect(s.data.verse.roundRobin).toBeUndefined());
    expect(s.tracks.map((t) => [t.muted, t.group])).toEqual([[false, s.tracks[0].group], [false, s.tracks[0].group]]);
    expect(s.tracks[0].group).toBeTruthy();
    // An Undo of it stays undone.
    Object.assign(s.track('Hit 1'), { group: undefined, muted: true });
    s.data.verse.roundRobin = { hit: s.track('Hit 2').dbId };
    s.agentWasHere();
    await waitFor(() => expect(within(row('Hit 1')).getByRole('button', { name: 'M' })).toHaveAttribute('title', 'Unmute'));
    expect(s.data.verse.roundRobin).toBeDefined();
  });

  it('Mute is heard at once; one the app refuses shows as it is', async () => {
    const { s } = await open();
    await add('hit', 'Hit 1');
    press('Hit 1', 'M');
    await waitFor(() => expect(s.heard()).toEqual([]));
    press('Hit 1', 'M');
    await waitFor(() => expect(s.heard()).toEqual(['Hit 1']));
    s.refuse.add('mute');
    press('Hit 1', 'M');
    await waitFor(() => expect(within(row('Hit 1')).getByRole('button', { name: 'M' })).toHaveAttribute('title', 'Mute'));
    expect(s.heard()).toEqual(['Hit 1']);
  });

  it('deleting asks first; then the row, its track and its data are gone and the next one plays', async () => {
    const { s } = await open();
    await add('hit', 'Hit 1');
    await add('hit', 'Hit 2');
    s.answer = false;
    press('Hit 2', '✕');
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(row('Hit 2')).toBeInTheDocument();
    s.answer = true;
    const { dbId } = s.track('Hit 2');
    press('Hit 2', '✕');
    await waitFor(() => expect(screen.queryByTestId('mix-asset-row-Hit 2')).toBeNull());
    await waitFor(() => expect(s.heard()).toEqual(['Hit 1']));
    expect(Object.keys(s.data.verse).filter((k) => k.includes(dbId))).toEqual([]);
  });
});

describe('changing a row', () => {
  it('🎲 gives another sample; a locked row keeps its own, also after the project is opened again', async () => {
    const { s, close } = await open();
    await add('shot', 'Shot 1');
    const first = s.track('Shot 1').sound;
    press('Shot 1', '🎲');
    await waitFor(() => expect(s.track('Shot 1').sound).not.toBe(first));
    await idle('Shot 1');
    const second = s.track('Shot 1').sound;
    expect(row('Shot 1')).toHaveTextContent(second!.split('/').pop()!);
    press('Shot 1', '🔓');
    expect(within(row('Shot 1')).getByRole('button', { name: '🎲' })).toBeDisabled();
    close();
    await open(s);
    await screen.findByTestId('mix-asset-row-Shot 1');
    expect(within(row('Shot 1')).getByRole('button', { name: '🔒' })).toBeInTheDocument();
    expect(s.track('Shot 1')).toMatchObject({ sound: second, restored: true });
  });

  it('🎲 all changes every row that is not locked, each to a sample of its own', async () => {
    const s = new Studio();
    s.files = ['a', 'b', 'c', 'd', 'e'].map((n) => file('impact', n));
    const first = jest.spyOn(Math, 'random').mockReturnValue(0); // two picks at once would be the same one
    await open(s);
    for (const name of ['Hit 1', 'Hit 2', 'Hit 3']) await add('hit', name);
    press('Hit 1', '🔓');
    const before = s.tracks.map((t) => t.sound);
    fireEvent.click(within(screen.getByTestId('mix-assets-section-hit')).getByRole('button', { name: '🎲 all' }));
    await waitFor(() => expect(s.tracks.slice(1).every((t, i) => t.sound !== before[i + 1])).toBe(true));
    await idle('Hit 2');
    await idle('Hit 3');
    first.mockRestore();
    expect(s.track('Hit 1').sound).toBe(before[0]);
    expect(new Set(s.tracks.map((t) => t.sound)).size).toBe(3);
  });

  describe('two changes in the same moment', () => {
    /** The next calls of this host method wait until the answer is called. */
    const hold = (s: Studio, name: string): (() => void) => {
      const host = s.host as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const method = host[name];
      let go = (): void => undefined;
      const held = new Promise<void>((done) => { go = done; });
      host[name] = async (...args) => { await held; return method(...args); };
      return () => { host[name] = method; go(); };
    };

    it.each([
      ['shot', 'Shot 1', (n: string) => add('shot', n), 'setTrackDrumKit'],
      ['note shot', 'MIDI Shot 1', (n: string) => addMidi('shot', n), 'shufflePreset'],
    ])('a %s locked while 🎲 loads its new sound has both, also when the project is opened again', async (_what, name, make, slow) => {
      const { s, close } = await open();
      await make(name);
      const first = s.track(name).sound;
      const go = hold(s, slow);
      press(name, '🎲');
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); // until the sound is on its way
      press(name, '🔓');
      go();
      await waitFor(() => expect(s.track(name).sound).not.toBe(first));
      await waitFor(() => expect(row(name)).toHaveTextContent(s.track(name).sound!.split('/').pop()!));
      expect(within(row(name)).getByRole('button', { name: '🔒' })).toBeInTheDocument();
      close();
      await open(s);
      const again = await screen.findByTestId(`mix-asset-row-${name}`);
      expect(within(again).getByRole('button', { name: '🔒' })).toBeInTheDocument();
      expect(again).toHaveTextContent(s.track(name).sound!.split('/').pop()!);
    });

    it.each(['setTrackDrumKit', 'writeMidiClip'])('a beat typed while 🎲 is busy (%s) is where the new sample plays', async (slow) => {
      const { s, close } = await open();
      await add('shot', 'Shot 1');
      const first = s.track('Shot 1').sound;
      const go = hold(s, slow);
      press('Shot 1', '🎲');
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
      fireEvent.change(within(row('Shot 1')).getByRole('spinbutton'), { target: { value: '6.5' } });
      go();
      await waitFor(() => expect(s.track('Shot 1').sound).not.toBe(first));
      await waitFor(() => expect(s.track('Shot 1').notes).toMatchObject([{ startBeat: 6.5 }]));
      close();
      await open(s);
      const again = await screen.findByTestId('mix-asset-row-Shot 1');
      expect(within(again).getByRole('spinbutton')).toHaveValue(6.5);
      expect(again).toHaveTextContent(s.track('Shot 1').sound!.split('/').pop()!);
    });

    it('🎲 on two rows gives each a sample of its own', async () => {
      const s = new Studio();
      s.files = ['a', 'b', 'c', 'd', 'e'].map((n) => file('impact', n));
      const first = jest.spyOn(Math, 'random').mockReturnValue(0); // two picks at once would be the same one
      await open(s);
      for (const name of ['Hit 1', 'Hit 2']) await add('hit', name);
      const before = s.tracks.map((t) => t.sound);
      const go = hold(s, 'getProjectData');
      press('Hit 1', '🎲');
      press('Hit 2', '🎲');
      go();
      await waitFor(() => expect(s.tracks.every((t, i) => t.sound !== before[i])).toBe(true));
      await idle('Hit 1');
      await idle('Hit 2');
      first.mockRestore();
      expect(new Set(s.tracks.map((t) => t.sound)).size).toBe(2);
      expect(s.project).toMatchObject(Object.fromEntries(Object.entries(s.project).filter(([k]) => k.includes('istory')).map(([k]) => [k, expect.arrayContaining(s.tracks.map((t) => t.sound))])));
    });
  });

  it('🎲 on the only sample there is says so', async () => {
    const { s } = await open();
    await add('riser', 'Riser 1');
    press('Riser 1', '🎲');
    await waitFor(() => expect(s.toasts).toHaveLength(1));
    expect(s.toasts[0]).toMatch(/only sample/);
    expect(s.track('Riser 1').sound).toBe(file('riser', 'up'));
  });

  it('a shot moves to the beat that is typed, never past the end', async () => {
    const { s } = await open();
    await add('shot', 'Shot 1');
    const beat = within(row('Shot 1')).getByRole('spinbutton');
    fireEvent.change(beat, { target: { value: '6.5' } });
    await waitFor(() => expect(s.track('Shot 1').notes).toMatchObject([{ startBeat: 6.5 }]));
    fireEvent.change(beat, { target: { value: '99' } });
    await waitFor(() => expect(s.track('Shot 1').notes).toMatchObject([{ startBeat: 15.75 }]));
    expect(beat).toHaveValue(15.75);
    s.refuse.add('clip');
    fireEvent.change(beat, { target: { value: '3' } });
    await waitFor(() => expect(s.toasts).toEqual(['clip refused']));
    expect(beat).toHaveValue(15.75); // where it still plays
  });

  it('▶ previews the row\'s sample until ■', async () => {
    const { s } = await open();
    await add('hit', 'Hit 1');
    press('Hit 1', '▶');
    expect(s.previews).toBe(s.track('Hit 1').sound);
    press('Hit 1', '■');
    expect(s.previews).toBeNull();
    s.refuse.add('preview');
    press('Hit 1', '▶');
    await waitFor(() => expect(within(row('Hit 1')).getByRole('button', { name: '▶' })).toBeInTheDocument());
  });

  it('FX opens the track\'s effects and closes them', async () => {
    await open();
    await add('hit', 'Hit 1');
    press('Hit 1', 'FX');
    expect(await screen.findByTestId('track-external-fx-section')).toBeInTheDocument();
    press('Hit 1', 'FX');
    expect(screen.queryByTestId('track-external-fx-section')).toBeNull();
  });
});

describe('note tracks', () => {
  it('play the scene\'s first bass note, or without a bass the root of the key', async () => {
    const { s } = await open();
    await addMidi('hit', 'MIDI Hit 1');
    expect(s.track('MIDI Hit 1').notes).toMatchObject([{ pitch: 38, startBeat: 0 }]);
    s.bass = [{ pitch: 45, startBeat: 2, durationBeats: 1 }, { pitch: 41, startBeat: 0, durationBeats: 1 }];
    await addMidi('riser', 'MIDI Riser 1');
    expect(s.track('MIDI Riser 1').notes).toMatchObject([{ pitch: 41, startBeat: 12, durationBeats: 4 }]);
    await addMidi('shot', 'MIDI Shot 1');
    expect(s.track('MIDI Shot 1').notes).toMatchObject([{ pitch: 41, startBeat: 0 }]);
  });

  it('🎲 goes through the presets and starts again after the last', async () => {
    const { s } = await open();
    await addMidi('hit', 'MIDI Hit 1');
    expect(row('MIDI Hit 1')).toHaveTextContent('Stab A');
    press('MIDI Hit 1', '🎲');
    await waitFor(() => expect(row('MIDI Hit 1')).toHaveTextContent('Stab B'));
    await idle('MIDI Hit 1');
    press('MIDI Hit 1', '🎲');
    await waitFor(() => expect(row('MIDI Hit 1')).toHaveTextContent('Stab A'));
    expect(s.track('MIDI Hit 1').sound).toBe('Stab A');
  });

  it('🎹 puts another instrument on the track; 🎲 then says where its sounds are changed', async () => {
    const { s, close } = await open();
    await addMidi('hit', 'MIDI Hit 1');
    press('MIDI Hit 1', '🎹');
    const drawer = screen.getByTestId('mix-assets-sound-drawer');
    fireEvent.click(await within(drawer).findByRole('button', { name: 'My rompler' }));
    expect(within(drawer).queryByRole('button', { name: 'Gone synth' })).toBeNull();
    await waitFor(() => expect(within(row('MIDI Hit 1')).getByText('My rompler')).toBeInTheDocument());
    expect(s.track('MIDI Hit 1').sound).toBe('My rompler');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Edit sound' }));
    expect(s.editors).toEqual([s.track('MIDI Hit 1').id]);
    press('MIDI Hit 1', '🎲');
    await waitFor(() => expect(s.toasts.join()).toContain('custom instrument'));
    close();
    await open(s);
    expect(await screen.findByTestId('mix-asset-row-MIDI Hit 1')).toHaveTextContent('My rompler');
  });

  it('an instrument that does not load says why in the drawer', async () => {
    const { s } = await open();
    await addMidi('hit', 'MIDI Hit 1');
    s.refuse.add('setTrackInstrument');
    press('MIDI Hit 1', '🎹');
    fireEvent.click(await screen.findByRole('button', { name: 'My rompler' }));
    expect(await screen.findByText('setTrackInstrument refused')).toBeInTheDocument();
    expect(row('MIDI Hit 1')).toHaveTextContent('Stab A');
  });
});

describe('the scene around the panel', () => {
  it('a riser still ends with the scene after the musician changes its tempo or length', async () => {
    const { s, again } = await open();
    await add('riser', 'Riser 1');
    s.bpm = 60;
    again();
    await waitFor(() => expect(s.track('Riser 1').notes).toMatchObject([{ startBeat: 14, durationBeats: 2 }]));
    s.bars = 2;
    again();
    await waitFor(() => expect(s.track('Riser 1').notes).toMatchObject([{ startBeat: 6, durationBeats: 2 }]));
  });

  it('a copied scene gets other samples, except in a locked row, and nothing of the first scene is changed', async () => {
    const { s, close } = await open();
    await add('hit', 'Hit 1');
    await add('shot', 'Shot 1');
    press('Shot 1', '🔓');
    const first = copy(s.data.verse);
    const [hit, shot] = [s.track('Hit 1').sound, s.track('Shot 1').sound];
    close();
    s.data.copy = copy(first);
    s.scene = 'copy';
    s.put('Hit 1');
    s.put('Shot 1');
    await open(s);
    await screen.findByTestId('mix-asset-row-Shot 1');
    expect(s.track('Hit 1').sound).toMatch(/^\/pack\/impact/);
    expect(s.track('Hit 1').sound).not.toBe(hit);
    expect(s.track('Shot 1').sound).toBe(shot);
    expect(Object.keys(s.data.copy).filter((k) => k.endsWith(':mixAsset')).sort()).toEqual(['track:db-3:mixAsset', 'track:db-4:mixAsset']);
    expect(s.data.verse).toEqual(first);
  });

  it('a track an agent added is listed', async () => {
    const { s } = await open();
    s.put('Hit 7');
    act(() => s.agentWasHere());
    expect(await screen.findByTestId('mix-asset-row-Hit 7')).toHaveTextContent('no sample');
  });

  it('without a scene it asks for one; a scene that cannot be read says why', async () => {
    const s = new Studio();
    s.refuse.add('context');
    const { unmount } = render(<MixAssetsPanel {...props(s, null)} />);
    expect(screen.getByText('Select a scene to add mix assets.')).toBeInTheDocument();
    unmount();
    await open(s);
    expect(await screen.findByText('context refused')).toBeInTheDocument();
  });
});
