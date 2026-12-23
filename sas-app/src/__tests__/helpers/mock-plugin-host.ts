/**
 * Scriptable PluginHost mock for panel behavior tests.
 *
 * Built for the generator-panel extraction program: the panel behavior tests
 * (synth-panel-behavior.test.tsx now; bass later) render a REAL panel
 * component from a sibling plugin repo against this mock and pin its
 * host-call sequences, scene-data keys, and rendered TrackRow props.
 *
 * Design rules:
 *  - Track handles carry DISTINCT `id` (engine) vs `dbId` (DB UUID) values so
 *    tests catch any code path that keys scene-data by the wrong identifier.
 *  - Every method is a jest.fn with a sensible default; tests override per
 *    scenario via `host.<method>.mockImplementation(...)`.
 *  - Event subscriptions are real registries with `fire.*` helpers.
 *  - `getTrackLevels` is deliberately ABSENT (panels must degrade to no
 *    meters via their `supportsMeters` feature-detect).
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface MockTrackHandle {
  id: string;
  dbId: string;
  name: string;
  role?: string;
  prompt?: string;
  instrumentPluginId?: string;
  instrumentName?: string;
  /** Alt-track group membership (SDK 2.66.0) — mirrors the host columns. */
  altGroupId?: string | null;
  altGroupOrder?: number | null;
}

export interface MockTrackInfo {
  muted: boolean;
  soloed: boolean;
  volume: number;
  pan: number;
  hasMidi: boolean;
  /** Only a host that knows turns sends it. */
  waiting?: boolean;
}

export interface MockHostOptions {
  handles?: MockTrackHandle[];
  /** Initial scene plugin_data (mutated by setSceneData/deleteSceneData). */
  sceneData?: Record<string, unknown>;
  /** Per-engine-id overrides merged over the getTrackInfo defaults. */
  trackInfo?: Record<string, Partial<MockTrackInfo>>;
}

type Listener<T extends unknown[]> = (...args: T) => void;

function makeEvent<T extends unknown[]>(): {
  subscribe: jest.Mock;
  fire: (...args: T) => void;
} {
  const listeners = new Set<Listener<T>>();
  const subscribe = jest.fn((cb: Listener<T>) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  });
  return { subscribe, fire: (...args: T) => { for (const l of [...listeners]) l(...args); } };
}

const VALID_ROLES: readonly string[] = ['bass', 'kicks', 'snares', 'hats', 'pads', 'keys', 'lead'];

/** One canonical LLM response the default generateWithLLM returns. */
export const DEFAULT_LLM_NOTES = [
  { pitch: 40, startBeat: 0, durationBeats: 1, velocity: 100 },
  { pitch: 45, startBeat: 2, durationBeats: 0.5, velocity: 110 },
];

export function createMockPluginHost(opts: MockHostOptions = {}) {
  const handles: MockTrackHandle[] = opts.handles ? [...opts.handles] : [];
  const sceneData: Record<string, unknown> = { ...(opts.sceneData ?? {}) };
  /** Alt-group rotation pins — transient in the real host too. */
  const altGroupPins: Record<string, boolean> = {};
  let createdCount = 0;

  const engineReady = makeEvent<[]>();
  const trackState = makeEvent<[string, { id: string; muted: boolean; solo: boolean; volume: number; pan: number }]>();
  const composeProgress = makeEvent<[{ phase: string; sceneId?: string; placeholders?: unknown[] }]>();
  const agentMutation = makeEvent<[]>();

  const host = {
    // --- track list / lifecycle ---
    adoptSceneTracks: jest.fn(async (): Promise<void> => {}),
    getPluginTracks: jest.fn(async (): Promise<MockTrackHandle[]> => [...handles]),
    getTrackInfo: jest.fn(async (trackId: string): Promise<MockTrackInfo & { id: string }> => ({
      id: trackId,
      muted: false,
      soloed: false,
      volume: 0.75,
      pan: 0,
      hasMidi: false,
      ...(opts.trackInfo?.[trackId] ?? {}),
    })),
    getTrackFxState: jest.fn(async (): Promise<Record<string, unknown>> => ({})),
    getTrackPlugins: jest.fn(async (): Promise<Array<{ name: string; index: number }>> => [
      { name: 'Surge XT', index: 0 },
    ]),
    getTrackInstrument: jest.fn(async (): Promise<unknown> => null),
    createTrack: jest.fn(async (options: { name?: string }): Promise<MockTrackHandle> => {
      createdCount += 1;
      const h: MockTrackHandle = {
        id: `eng-new-${createdCount}`,
        dbId: `db-new-${createdCount}`,
        name: options?.name ?? `created-${createdCount}`,
      };
      handles.push(h);
      return h;
    }),
    deleteTrack: jest.fn(async (trackId: string): Promise<void> => {
      const i = handles.findIndex((h) => h.id === trackId);
      if (i >= 0) handles.splice(i, 1);
    }),
    duplicateTrack: jest.fn(async (trackId: string): Promise<MockTrackHandle> => {
      const src = handles.find((h) => h.id === trackId);
      createdCount += 1;
      const h: MockTrackHandle = {
        id: `eng-dup-${createdCount}`,
        dbId: `db-dup-${createdCount}`,
        name: `${src?.name ?? 'track'}-copy`,
      };
      handles.push(h);
      return h;
    }),
    reorderTracks: jest.fn(async (): Promise<void> => {}),
    setTrackName: jest.fn(async (): Promise<void> => {}),

    // --- alt-track groups (SDK 2.66.0) ---
    // Faithful enough for panel behavior: stamps the same handle columns the
    // real host writes to `tracks`, so getPluginTracks reflects grouping on
    // the next load exactly as production does.
    groupTrackAlternatives: jest.fn(async (trackIds: readonly string[]): Promise<void> => {
      const members = handles.filter((h) => trackIds.includes(h.id));
      const existing = members.map((m) => m.altGroupId).find((g): g is string => !!g);
      const groupId = existing ?? `alt-group-${trackIds.join('-')}`;
      let next = Math.max(
        -1,
        ...handles.filter((h) => h.altGroupId === groupId).map((h) => h.altGroupOrder ?? 0),
      ) + 1;
      for (const m of members) {
        if (m.altGroupId === groupId) continue;
        m.altGroupId = groupId;
        m.altGroupOrder = next;
        next += 1;
      }
    }),
    removeTrackAlternative: jest.fn(async (trackId: string): Promise<void> => {
      const target = handles.find((h) => h.id === trackId);
      if (!target?.altGroupId) return;
      const groupId = target.altGroupId;
      target.altGroupId = null;
      target.altGroupOrder = null;
      const remaining = handles.filter((h) => h.altGroupId === groupId);
      if (remaining.length === 1) {
        remaining[0].altGroupId = null;
        remaining[0].altGroupOrder = null;
      }
    }),
    setAltGroupPinned: jest.fn(async (groupId: string, pinned: boolean): Promise<void> => {
      if (pinned) altGroupPins[groupId] = true;
      else delete altGroupPins[groupId];
    }),
    getAltGroupPinStates: jest.fn(async (): Promise<Record<string, boolean>> => ({ ...altGroupPins })),

    // --- scene data (mutates the fixture map) ---
    getAllSceneData: jest.fn(async (): Promise<Record<string, unknown>> => ({ ...sceneData })),
    getSceneData: jest.fn(async (_sceneId: string, key: string): Promise<unknown> => sceneData[key] ?? null),
    setSceneData: jest.fn(async (_sceneId: string, key: string, value: unknown): Promise<void> => {
      sceneData[key] = value;
    }),
    deleteSceneData: jest.fn(async (_sceneId: string, key: string): Promise<void> => {
      delete sceneData[key];
    }),

    // --- generation ---
    getMusicalContext: jest.fn(async () => ({
      key: 'F',
      mode: 'minor',
      bpm: 172,
      bars: 4,
      genre: 'drum and bass',
      timeSignature: '4/4',
      chordProgression: [],
      contractPrompt: null,
    })),
    getGenerationContext: jest.fn(async () => ({
      chordProgression: { key: { tonic: 'F', mode: 'minor' }, chordsWithTiming: [], genre: 'drum and bass' },
      concurrentTracks: [],
    })),
    classifyPresetCategory: jest.fn(async (): Promise<string> => 'Synths'),
    getValidRoles: jest.fn((): readonly string[] => VALID_ROLES),
    generateWithLLM: jest.fn(async (_req: { system: string; user: string; responseFormat?: string }) => ({
      content: JSON.stringify({ notes: DEFAULT_LLM_NOTES, role: 'bass' }),
      tokensUsed: 0,
      model: 'test',
    })),
    postProcessMidi: jest.fn(async (notes: unknown[]): Promise<unknown[]> => notes),
    writeMidiClip: jest.fn(async () => ({ notesInserted: 2, bars: 4 })),
    clearMidi: jest.fn(async (): Promise<void> => {}),
    readMidiNotes: jest.fn(async () => ({ clips: [] as Array<{ startTime: number; endTime: number; notes: unknown[] }> })),

    // --- mixer ---
    setTrackMute: jest.fn(async (): Promise<void> => {}),
    setTrackSolo: jest.fn(async (): Promise<void> => {}),
    setTrackVolume: jest.fn(async (): Promise<void> => {}),
    setTrackPan: jest.fn(async (): Promise<void> => {}),
    setTrackRole: jest.fn(async (): Promise<void> => {}),
    isAnySoloActive: jest.fn(async (): Promise<boolean> => false),

    // --- preset / sound ---
    shufflePreset: jest.fn(async () => ({ presetName: 'Preset_1', presetCategory: 'Basses-Low' })),
    getPluginState: jest.fn(async (): Promise<string> => 'VT_STATE'),
    setPluginState: jest.fn(async (): Promise<void> => {}),
    getRawPluginState: jest.fn(async (): Promise<string> => 'RAW_STATE'),
    setRawPluginState: jest.fn(async (): Promise<void> => {}),
    getTrackSound: jest.fn(async (): Promise<unknown> => null),
    persistTrackPresetState: jest.fn(async (): Promise<void> => {}),

    // --- FX ---
    toggleTrackFx: jest.fn(async (): Promise<void> => {}),
    setTrackFxPreset: jest.fn(async (): Promise<{ dryWet?: number }> => ({})),
    setTrackFxDryWet: jest.fn(async (): Promise<void> => {}),

    // --- instrument picker ---
    getAvailableInstruments: jest.fn(async (): Promise<unknown[]> => []),
    setTrackInstrument: jest.fn(async (): Promise<void> => {}),
    showInstrumentEditor: jest.fn(async (): Promise<void> => {}),

    // --- misc ---
    auditionNote: jest.fn(async (): Promise<void> => {}),
    exportTracksAsMidiBundle: jest.fn(async () => ({
      success: true as const,
      filePath: '/tmp/midi-tracks.zip',
      trackCount: 1,
      skippedCount: 0,
    })),
    showToast: jest.fn(),

    // --- optional transition surface (present so transition scenes exercise) ---
    listSceneFamilyTracks: jest.fn(async (): Promise<unknown[]> => []),
    listImportableTracks: jest.fn(async (): Promise<unknown> => ({ groups: [] })),
    readImportableTrackMidi: jest.fn(async () => ({ clips: [] as Array<{ notes: unknown[] }> })),
    getSceneKey: jest.fn(async (): Promise<{ key: string; mode: string } | null> => ({ key: 'F', mode: 'minor' })),
    setTrackVolumeAutomation: jest.fn(async (): Promise<void> => {}),

    // --- events ---
    onEngineReady: engineReady.subscribe,
    onTrackStateChange: trackState.subscribe,
    onComposeProgress: composeProgress.subscribe,
    onAfterAgentMutation: agentMutation.subscribe,

    // NOTE: no getTrackLevels — meters must degrade.
  };

  return {
    host,
    /** Live handle list (mutated by createTrack/deleteTrack). */
    handles,
    /** Live scene-data map (mutated by set/deleteSceneData). */
    sceneData,
    fire: {
      engineReady: engineReady.fire,
      trackStateChange: trackState.fire,
      composeProgress: composeProgress.fire,
      agentMutation: agentMutation.fire,
    },
  };
}

export type MockPluginHost = ReturnType<typeof createMockPluginHost>;

/**
 * Assert every scene-data key a panel wrote/deleted is dbId-based.
 * Fails on any key that names an engine id or an unknown id.
 */
export function assertSceneDataKeysUseDbIds(
  mock: MockPluginHost,
  knownDbIds: readonly string[],
): void {
  const writtenKeys = [
    ...mock.host.setSceneData.mock.calls.map((c: unknown[]) => c[1] as string),
    ...mock.host.deleteSceneData.mock.calls.map((c: unknown[]) => c[1] as string),
  ];
  for (const key of writtenKeys) {
    const m = /^track:([^:]+):/.exec(key);
    if (!m) continue; // non-track keys (none expected today, tolerated)
    expect(knownDbIds).toContain(m[1]);
  }
}
