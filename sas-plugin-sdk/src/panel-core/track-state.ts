/**
 * Per-track state model shared by every generator panel built on the
 * panel-core. Verbatim generalization of the synth panel's SynthTrackState
 * (SynthGeneratorPanel.tsx:67–100) — field names, defaults, and semantics are
 * frozen by the Phase-0 behavior pin.
 *
 * @since SDK 2.35.0
 */

import type {
  PluginTrackHandle,
  PluginTrackRuntimeState,
  PluginMidiNote,
} from '../types/plugin-sdk.types';
import type { DrawerTab } from '../components/TrackDrawer';
import type { GenerationStep } from './generation-progress';

/** Internal track state combining handle + runtime state + prompt. */
export interface GeneratorTrackState {
  handle: PluginTrackHandle;
  prompt: string;
  role: string;
  runtimeState: PluginTrackRuntimeState;
  // Unified drawer state (fx / pick / edit / history tabs).
  drawerOpen: boolean;
  drawerTab: DrawerTab;
  editorStage: boolean;
  isGenerating: boolean;
  error: string | null;
  hasMidi: boolean;
  generationProgress: number;
  /**
   * Live step of the in-flight generation turn (label + optional counts /
   * bar floor), or null when idle. Transient render state: set by the core's
   * generation wrapper, never persisted, and rebuilt-to-null by loadTracks —
   * a scene switch can never show a stale label. @since SDK 3.11.0
   */
  generationStep: GenerationStep | null;
  // Piano-roll edit state. `editNotes` is the live, editable copy of the
  // track's MIDI (loaded lazily when the Edit tab is first opened, or seeded
  // from a fresh generation). `editBars`/`editBpm` size the grid + the save
  // span; `editBeatsPerBar` is the scene meter's QUARTER notes per bar
  // (panelQuarterNotesPerBar — 4 in 4/4, fractional for odd /8 meters) and
  // sizes the piano-roll's bar width. @since SDK 2.50.0
  editNotes: PluginMidiNote[];
  editBars: number;
  editBpm: number;
  editBeatsPerBar: number;
  instrumentPluginId: string | null;
  instrumentName: string | null;
  instrumentMissing: boolean;
  /**
   * Per-track shuffle history: sound/preset names already handed back since
   * the track was created OR since the history was reset (which happens
   * automatically when the pool is exhausted — the family shuffle adapter
   * reports "exhausted" and the core wipes the history and retries). Cycle
   * pattern: cycle through everything before any repeat.
   */
  shuffleHistory: Set<string>;
}

/**
 * Fresh track state with the panel defaults (the add-track literal at
 * SynthGeneratorPanel.tsx:634–654). `overrides` lets loadTracks hydrate
 * prompt/role/runtime/fx/etc. from fetched state in one construction.
 */
export function newTrackState(
  handle: PluginTrackHandle,
  overrides: Partial<Omit<GeneratorTrackState, 'handle'>> = {},
): GeneratorTrackState {
  return {
    handle,
    prompt: '',
    role: '',
    runtimeState: { id: handle.id, muted: false, solo: false, volume: 0.75, pan: 0 },
    drawerOpen: false,
    drawerTab: 'fx',
    editorStage: false,
    isGenerating: false,
    error: null,
    hasMidi: false,
    generationProgress: 0,
    generationStep: null,
    editNotes: [],
    editBars: 4,
    editBpm: 120,
    editBeatsPerBar: 4,
    instrumentPluginId: handle.instrumentPluginId ?? null,
    instrumentName: handle.instrumentName ?? null,
    instrumentMissing: false,
    shuffleHistory: new Set<string>(),
    ...overrides,
  };
}

/**
 * A load must not put back what the user changed while it read: the mute, solo, volume and pan of the tracks `mixChanged`
 * names, and the order of the rows when `orderChanged`. A track that is new to the panel stays behind the ordered ones.
 */
export function keepNewerEdits(
  prev: readonly GeneratorTrackState[],
  next: readonly GeneratorTrackState[],
  mixChanged: (dbId: string) => boolean,
  orderChanged: boolean,
): GeneratorTrackState[] {
  const shown = new Map(prev.map((track, at) => [track.handle.dbId, { at, state: track.runtimeState }]));
  const kept = next.map((track): GeneratorTrackState => {
    const state = shown.get(track.handle.dbId)?.state;
    if (!state || !mixChanged(track.handle.dbId)) return track;
    const { muted, solo, volume, pan } = state;
    return { ...track, runtimeState: { ...track.runtimeState, muted, solo, volume, pan } };
  });
  const place = ({ handle }: GeneratorTrackState): number => shown.get(handle.dbId)?.at ?? prev.length;
  return orderChanged ? kept.sort((a, b) => place(a) - place(b)) : kept;
}

/**
 * A load must not take away a row that was added while it read, nor bring back one that was deleted: its list is older.
 * `shownBefore` holds the rows (stable ids) that the panel showed when the load began.
 */
export function keepNewerRows(
  prev: readonly GeneratorTrackState[],
  next: readonly GeneratorTrackState[],
  shownBefore: ReadonlySet<string>,
): GeneratorTrackState[] {
  const id = ({ handle }: GeneratorTrackState): string => handle.dbId;
  const loaded = new Set(next.map(id));
  const shown = new Set(prev.map(id));
  const deleted = (track: GeneratorTrackState): boolean => shownBefore.has(id(track)) && !shown.has(id(track));
  const added = (track: GeneratorTrackState): boolean => !shownBefore.has(id(track)) && !loaded.has(id(track));
  return [...next.filter((track) => !deleted(track)), ...prev.filter(added)];
}

/**
 * Merge a freshly loaded track list with the previous in-memory one, keyed by
 * the stable DB UUID. `loadTracks` rebuilds every row from engine/DB state
 * (`newTrackState` → `editNotes: []`, `drawerOpen: false`), so three kinds of
 * purely in-memory state must ride across the reload for tracks that survive:
 *
 * - the piano-roll edit buffer (`editNotes/editBars/editBpm/editBeatsPerBar`) —
 *   `editLoadStartedRef` is a permanent "loaded once" latch, so wiping the
 *   buffer would leave the Edit tab empty while the MIDI sits safe in the
 *   engine + DB;
 * - the drawer's view state (`drawerOpen/drawerTab/editorStage`) — a reload is
 *   a DATA refresh, not a UI reset. Any agent mutation (e.g. an ephemeral
 *   `scene_set_loop_range` from the chat agent) fires `onAfterAgentMutation`
 *   → reload; the user's open piano roll must not slam shut;
 * - the sounds Shuffle already gave (`shuffleHistory`) — it goes through them all
 *   before any repeat.
 *
 * Everything else (runtime state, hasMidi, instrument, progress) comes fresh
 * from `next`. Tracks absent from `prev` (new, or a scene switch that emptied
 * `prev`) are returned as loaded. Pure; row order follows `next`.
 *
 * @since SDK 3.16.0
 */
export function carryTrackViewState(
  prev: readonly GeneratorTrackState[],
  next: readonly GeneratorTrackState[],
): GeneratorTrackState[] {
  const prevByDbId = new Map<string, GeneratorTrackState>(prev.map((p) => [p.handle.dbId, p]));
  return next.map((ts): GeneratorTrackState => {
    const carry = prevByDbId.get(ts.handle.dbId);
    return carry
      ? {
          ...ts,
          editNotes: carry.editNotes,
          editBars: carry.editBars,
          editBpm: carry.editBpm,
          editBeatsPerBar: carry.editBeatsPerBar,
          drawerOpen: carry.drawerOpen,
          drawerTab: carry.drawerTab,
          editorStage: carry.editorStage,
          shuffleHistory: carry.shuffleHistory,
        }
      : ts;
  });
}

const FRIENDLY_FAMILY_LABELS: Readonly<Record<string, string>> = {
  drum: 'Drums',
  drums: 'Drums',
  synth: 'Synth',
  bass: 'Bass',
  arp: 'Arp',
  ensemble: 'Ensemble',
  pad: 'Pad',
  pads: 'Pad',
  instrument: 'Instrument',
};

/**
 * Returns the friendly display label for a generator track prefix
 * (e.g. `'drum'` -> `'Drums'`, `'synth'` -> `'Synth'`).
 */
export function friendlyTrackLabel(prefix: string): string {
  const key = prefix.trim().toLowerCase();
  if (!key) return 'Track';
  return FRIENDLY_FAMILY_LABELS[key] ?? `${key[0].toUpperCase()}${key.slice(1)}`;
}

/**
 * Picks the next sequential friendly track name (`"Drums 1"`, `"Drums 2"`, `"Synth 1"`, ...),
 * matching case-insensitively and reusing gaps when an earlier numbered track was deleted.
 * Leaves existing saved track names untouched.
 */
export function nextFriendlyTrackName(baseLabel: string, existingNames: readonly string[]): string {
  const label = baseLabel.trim() || 'Track';
  const taken = new Set(existingNames.map((n) => n.trim().toLowerCase()));
  let n = 1;
  while (taken.has(`${label} ${n}`.toLowerCase())) {
    n += 1;
  }
  return `${label} ${n}`;
}
