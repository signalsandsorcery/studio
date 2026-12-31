/**
 * carryTrackViewState — the loadTracks merge that keeps purely in-memory
 * state alive across a reload. Regression pin for the "agent mutation slams
 * every open drawer shut" bug: an ephemeral loop-range change from the chat
 * agent fired onAfterAgentMutation → loadTracks, which rebuilt every row with
 * drawerOpen:false while the user had the Edit-tab piano roll open.
 */
import { newTrackState, carryTrackViewState, friendlyTrackLabel, nextFriendlyTrackName, keepNewerEdits, keepNewerRows, type GeneratorTrackState } from '../track-state';
import type { PluginTrackHandle, PluginMidiNote } from '../../types/plugin-sdk.types';

function handle(dbId: string, id = `eng-${dbId}`): PluginTrackHandle {
  return { id, dbId, name: `synth-${dbId}` } as PluginTrackHandle;
}

const NOTES: PluginMidiNote[] = [
  { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
  { pitch: 64, startBeat: 60, durationBeats: 2, velocity: 90 },
] as PluginMidiNote[];

function loaded(dbId: string, overrides: Partial<GeneratorTrackState> = {}): GeneratorTrackState {
  return newTrackState(handle(dbId), overrides);
}

describe('carryTrackViewState', () => {
  it('keeps the drawer open on the Edit tab and the edit buffer intact across a reload', () => {
    const prev = [
      loaded('a', {
        drawerOpen: true,
        drawerTab: 'edit',
        editorStage: true,
        editNotes: NOTES,
        editBars: 16,
        editBpm: 128,
        editBeatsPerBar: 4,
      }),
    ];
    // What loadTracks rebuilds: fresh defaults + fresh data.
    const next = [loaded('a', { hasMidi: true, prompt: 'dark pad' })];

    const [merged] = carryTrackViewState(prev, next);
    expect(merged.drawerOpen).toBe(true);
    expect(merged.drawerTab).toBe('edit');
    expect(merged.editorStage).toBe(true);
    expect(merged.editNotes).toBe(NOTES);
    expect(merged.editBars).toBe(16);
    expect(merged.editBpm).toBe(128);
    // Fresh data still wins for everything that is not view/edit state.
    expect(merged.hasMidi).toBe(true);
    expect(merged.prompt).toBe('dark pad');
  });

  it('keeps the sounds Shuffle already gave', () => {
    const [merged] = carryTrackViewState([loaded('a', { shuffleHistory: new Set(['Warm Pad', 'Dark Pad']) })], [loaded('a')]);
    expect([...merged.shuffleHistory]).toEqual(['Warm Pad', 'Dark Pad']);
  });

  it('takes runtime state, progress and instrument from the fresh row, never the stale one', () => {
    const prev = [
      loaded('a', {
        drawerOpen: true,
        isGenerating: true,
        generationProgress: 0.5,
        runtimeState: { id: 'eng-a', muted: true, solo: false, volume: 0.2, pan: 0 },
        instrumentName: 'Old Synth',
      }),
    ];
    const next = [
      loaded('a', {
        runtimeState: { id: 'eng-a', muted: false, solo: true, volume: 0.9, pan: -0.5 },
        instrumentName: 'New Synth',
      }),
    ];
    const [merged] = carryTrackViewState(prev, next);
    expect(merged.drawerOpen).toBe(true);
    expect(merged.isGenerating).toBe(false);
    expect(merged.generationProgress).toBe(0);
    expect(merged.runtimeState).toEqual({ id: 'eng-a', muted: false, solo: true, volume: 0.9, pan: -0.5 });
    expect(merged.instrumentName).toBe('New Synth');
  });

  it('matches by stable dbId even when the engine id changed', () => {
    const prev = [loaded('a', { drawerOpen: true, drawerTab: 'history' })];
    const next = [newTrackState(handle('a', 'eng-a-reloaded'))];
    const [merged] = carryTrackViewState(prev, next);
    expect(merged.handle.id).toBe('eng-a-reloaded');
    expect(merged.drawerOpen).toBe(true);
    expect(merged.drawerTab).toBe('history');
  });

  it('returns new tracks (or a scene switch with empty prev) untouched, in next order, dropping vanished rows', () => {
    const prev = [loaded('gone', { drawerOpen: true }), loaded('b', { drawerOpen: true, drawerTab: 'edit' })];
    const next = [loaded('c'), loaded('b')];
    const merged = carryTrackViewState(prev, next);
    expect(merged.map((t) => t.handle.dbId)).toEqual(['c', 'b']);
    expect(merged[0].drawerOpen).toBe(false);
    expect(merged[1].drawerOpen).toBe(true);
    expect(merged[1].drawerTab).toBe('edit');

    const fromEmpty = carryTrackViewState([], next);
    expect(fromEmpty).toEqual(next);
  });

  it('does not mutate its inputs', () => {
    const prev = [loaded('a', { drawerOpen: true })];
    const next = [loaded('a')];
    const nextSnapshot = { ...next[0] };
    carryTrackViewState(prev, next);
    expect(next[0]).toEqual(nextSnapshot);
    expect(prev[0].drawerOpen).toBe(true);
  });
});

describe('keepNewerRows', () => {
  const merged = (before: string[], shown: string[], read: string[]): string[] =>
    keepNewerRows(shown.map((id) => loaded(id)), read.map((id) => loaded(id)), new Set(before)).map(({ handle: { dbId } }) => dbId);

  it('keeps a row that was added while the load read, and leaves a deleted one gone', () => {
    expect(merged([], ['new'], [])).toEqual(['new']);
    expect(merged(['a'], ['a', 'new'], ['a'])).toEqual(['a', 'new']);
    expect(merged(['a', 'b'], ['b'], ['a', 'b'])).toEqual(['b']);
  });

  it('takes the load for everything else', () => {
    expect(merged(['a'], ['a'], ['a', 'elsewhere'])).toEqual(['a', 'elsewhere']);
    expect(merged(['a', 'gone'], ['a', 'gone'], ['a'])).toEqual(['a']);
    expect(merged(['old'], ['old'], ['b', 'c'])).toEqual(['b', 'c']);
    expect(merged([], ['new'], ['new'])).toEqual(['new']);
  });
});

describe('friendlyTrackLabel & nextFriendlyTrackName', () => {
  it('maps generator prefixes to friendly labels', () => {
    expect(friendlyTrackLabel('drum')).toBe('Drums');
    expect(friendlyTrackLabel('synth')).toBe('Synth');
    expect(friendlyTrackLabel('bass')).toBe('Bass');
    expect(friendlyTrackLabel('arp')).toBe('Arp');
    expect(friendlyTrackLabel('ensemble')).toBe('Ensemble');
    expect(friendlyTrackLabel('pad')).toBe('Pad');
    expect(friendlyTrackLabel('instrument')).toBe('Instrument');
    expect(friendlyTrackLabel('custom')).toBe('Custom');
  });

  it('numbers tracks sequentially, matches case-insensitively, and reuses gaps', () => {
    expect(nextFriendlyTrackName('Drums', [])).toBe('Drums 1');
    expect(nextFriendlyTrackName('Drums', ['Drums 1'])).toBe('Drums 2');
    expect(nextFriendlyTrackName('Synth', ['synth 1', 'My Lead', 'Synth 3'])).toBe('Synth 2');
    expect(nextFriendlyTrackName('Synth', ['Synth 1', 'Synth 2', 'Synth 3'])).toBe('Synth 4');
  });
});

describe('keepNewerEdits', () => {
  const mixed = (dbId: string, volume: number, muted = false): GeneratorTrackState =>
    loaded(dbId, { runtimeState: { id: `eng-${dbId}`, muted, solo: false, volume, pan: 0 } });
  const read = [mixed('a', 0.75), mixed('b', 0.75), mixed('new', 0.75)];

  it('a load does not put back a fader moved while it read, and brings the others', () => {
    const merged = keepNewerEdits([mixed('a', 0.5, true), mixed('b', 0.1)], read, (id) => id === 'a', false);
    expect(merged.map(({ handle: { dbId }, runtimeState: { volume, muted } }) => [dbId, volume, muted]))
      .toEqual([['a', 0.5, true], ['b', 0.75, false], ['new', 0.75, false]]);
  });
  it('nor rows moved while it read; a new track comes last', () => {
    const ids = (changed: boolean): string[] =>
      keepNewerEdits([mixed('b', 1), mixed('a', 1)], read, () => false, changed).map(({ handle: { dbId } }) => dbId);
    expect(ids(true)).toEqual(['b', 'a', 'new']);
    expect(ids(false)).toEqual(['a', 'b', 'new']);
  });
});
