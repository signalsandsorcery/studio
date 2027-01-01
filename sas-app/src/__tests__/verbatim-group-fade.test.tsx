/**
 * handleCreateVerbatimGroupFade + group slider/delete — the panel-core group
 * fade machinery (bass basslines), exercised through the SHIPPED SDK dist via
 * renderHook on useTransitionOps with a mock host + group adapter.
 *
 * Load-bearing pins:
 *  - NO LLM call anywhere in the flow (verbatim copy is the user decision),
 *  - per-member sequence: createTrack → verbatim MIDI value-copy CLAMPED to
 *    the transition span → copySnapshot (exact sound) → copyTrackFxFrom →
 *    shared 'volume' fade curve at the adapter's staggered default,
 *  - per-member FadeMeta sharing groupId (= first copy's dbId) + family group
 *    metas via writeGroupMetas,
 *  - LIFO rollback on mid-group failure (tracks deleted, keys cleaned),
 *  - track-budget rejection before any engine work,
 *  - group slider re-applies ONE curve per member + persists sliderPos,
 *  - group delete removes every member track + fade/family keys.
 */
import { renderHook, act, waitFor } from '@testing-library/react';
import {
  useTransitionOps,
  buildFadeVolumeCurve,
  type GeneratorPanelAdapter,
  type PluginHost,
  type ResolvedGroupFade,
  type VerbatimFadeMember,
} from '@signalsandsorcery/plugin-sdk';

const BARS = 4;
const BPM = 120;

interface HostState {
  createdCount: number;
  sceneWrites: Array<{ sceneId: string; key: string; value: unknown }>;
}

function makeHost(state: HostState, overrides: Record<string, unknown> = {}): PluginHost {
  return {
    getMusicalContext: jest.fn(async () => ({ bars: BARS, bpm: BPM, key: 'C', mode: 'minor' })),
    createTrack: jest.fn(async (opts: { name: string }) => {
      state.createdCount += 1;
      return { id: `eng-new-${state.createdCount}`, dbId: `db-new-${state.createdCount}`, name: opts.name };
    }),
    setTrackRole: jest.fn(async () => {}),
    readImportableTrackMidi: jest.fn(async () => ({
      clips: [
        {
          notes: [
            { pitch: 36, startBeat: 0, durationBeats: 4, velocity: 100 },
            { pitch: 38, startBeat: 14, durationBeats: 8, velocity: 90 }, // clamps to 2 beats
            { pitch: 40, startBeat: 20, durationBeats: 1, velocity: 80 }, // dropped (past span)
          ],
        },
      ],
    })),
    getTrackSound: jest.fn(async () => ({
      kind: 'preset',
      state: 'SURGE-BLOB',
      label: 'Deep Sub',
      stateType: 'valuetree',
    })),
    writeMidiClip: jest.fn(async () => {}),
    copyTrackFxFrom: jest.fn(async () => ({ builtIn: ['reverb'], externalCopied: 0, externalMissing: [] })),
    setTrackVolumeAutomation: jest.fn(async () => {}),
    setTrackVolume: jest.fn(async () => {}),
    setSceneData: jest.fn(async (sceneId: string, key: string, value: unknown) => {
      state.sceneWrites.push({ sceneId, key, value });
    }),
    deleteSceneData: jest.fn(async () => {}),
    deleteTrack: jest.fn(async () => {}),
    getAllSceneData: jest.fn(async () => ({})),
    generateWithLLM: jest.fn(async () => ({ content: '{}' })), // must NEVER fire
    setTrackMute: jest.fn(async () => {}),
    setTrackSolo: jest.fn(async () => {}),
    showToast: jest.fn(),
    ...overrides,
  } as unknown as PluginHost;
}

const MEMBERS: VerbatimFadeMember[] = [
  { dbId: 'src-v0', name: 'bass-1-v0', role: 'bass', memberIndex: 0, memberLabel: 'low', familyMeta: { p: 'low' } },
  { dbId: 'src-v1', name: 'bass-1-v1', role: 'bass', memberIndex: 1, memberLabel: 'offbeats', familyMeta: { p: 'off' } },
];

function makeAdapter(overrides: Record<string, unknown> = {}): {
  adapter: GeneratorPanelAdapter;
  copySnapshot: jest.Mock;
  expandSubject: jest.Mock;
  writeGroupMetas: jest.Mock;
} {
  const copySnapshot = jest.fn(async () => 'Deep Sub');
  const expandSubject = jest.fn(async () => MEMBERS);
  const writeGroupMetas = jest.fn(async () => {});
  const adapter = {
    identity: {
      familyKey: 'bass',
      familyLabel: 'Bass',
      trackNamePrefix: 'bass',
      logTag: 'test',
      accentColor: '#F97316',
      transitionAccentColor: '#9333EA',
      placeholderAccentColor: '#3B82F6',
      maxTracks: 16,
      estimatedGenerationMs: 1000,
    },
    features: {
      instrumentPicker: false,
      bulkComposePlaceholders: false,
      exportMidi: false,
      transitionDesigner: true,
      importTracks: false,
    },
    createTrackOptions: () => ({ loadSynth: true, synthName: 'Surge XT' }),
    applyPortedTrackSound: async () => {},
    buildSystemPrompt: () => 'test',
    parseNotesResponse: () => null,
    sound: {
      applySound: async () => {},
      captureSoundDescriptor: async () => null,
      copySnapshot,
      descriptorFromSnapshot: () => null,
      acceptedSnapshotKind: 'preset',
      historyMax: 12,
      importSoundLabel: 'Import Preset',
      importNoun: 'preset',
      previousSoundLabel: 'Previous preset',
    },
    shuffle: { shuffle: async () => ({ appliedName: 'x' }), isExhaustedError: () => false },
    generation: { generate: async () => {} },
    transitionGroup: {
      fadeOnly: true as const,
      mapColumnSubjects: async (_s: string, t: unknown[]) => t,
      expandSubject,
      writeGroupMetas,
      cleanupKeySuffixes: ['bassVoice'],
      defaultSliderPos: (d: 'in' | 'out') => (d === 'out' ? 0.35 : 0.65),
      fadeEstimateMs: 4000,
      ...(overrides.transitionGroup as object | undefined),
    },
    ...overrides,
  } as unknown as GeneratorPanelAdapter;
  return { adapter, copySnapshot, expandSubject, writeGroupMetas };
}

function renderOps(host: PluginHost, adapter: GeneratorPanelAdapter, tracksLen = 0) {
  const setTracks = jest.fn();
  const setFadesMeta = jest.fn();
  const loadTracks = jest.fn(async () => {});
  const hook = renderHook(() =>
    useTransitionOps({
      host,
      adapter,
      activeSceneId: 'trans-scene',
      isConnected: true,
      isAuthenticated: false, // verbatim fades need NO auth (no LLM)
      sceneContext: {
        sceneType: 'transition',
        transitionFromSceneId: 'from-scene',
        transitionToSceneId: 'to-scene',
        hasContract: true,
      } as never,
      tracks: Array.from({ length: tracksLen }, (_, i) => ({
        handle: { id: `eng-${i}`, dbId: `db-${i}`, name: `t${i}` },
      })) as never,
      setTracks,
      loadTracks,
      setCrossfadePairsMeta: jest.fn(),
      setFadesMeta,
      resolvedCrossfadePairs: [],
      resolvedFades: [],
    }),
  );
  return { hook, setTracks, setFadesMeta, loadTracks };
}

const SUBJECT = { dbId: 'src-v0', name: 'Bassline (2 voices)', role: 'bass' };

/** Run a create that MUST fail, catching inside act so mock state stays
 *  reliably observable (the `expect(act()).rejects` pattern is not). */
async function createExpectingError(
  hook: { result: { current: ReturnType<typeof useTransitionOps> } },
  direction: 'in' | 'out',
): Promise<Error> {
  let caught: unknown = null;
  await act(async () => {
    try {
      await hook.result.current.handleCreateVerbatimGroupFade(SUBJECT, direction);
    } catch (e) {
      caught = e;
    }
  });
  expect(caught).toBeInstanceOf(Error);
  return caught as Error;
}

describe('handleCreateVerbatimGroupFade', () => {
  it('copies every member verbatim (clamped MIDI + sound + FX) with the staggered shared curve — NO LLM', async () => {
    const state: HostState = { createdCount: 0, sceneWrites: [] };
    const host = makeHost(state);
    const { adapter, copySnapshot, expandSubject, writeGroupMetas } = makeAdapter();
    const { hook, loadTracks } = renderOps(host, adapter);

    await act(async () => {
      await hook.result.current.handleCreateVerbatimGroupFade(SUBJECT, 'out');
    });

    // Source resolution: fade-out expands from the FROM scene.
    expect(expandSubject).toHaveBeenCalledWith('from-scene', 'src-v0');
    // NO LLM anywhere.
    expect(host.generateWithLLM).not.toHaveBeenCalled();

    // Two member tracks created with family options + member index suffixes.
    expect(host.createTrack).toHaveBeenCalledTimes(2);
    const names = (host.createTrack as jest.Mock).mock.calls.map((c) => (c[0] as { name: string }).name);
    expect(names[0]).toMatch(/^bass-\d+-fade-out-v0$/);
    expect(names[1]).toMatch(/^bass-\d+-fade-out-v1$/);

    // VERBATIM MIDI, value-copied and clamped to the 16-beat span.
    expect(host.writeMidiClip).toHaveBeenCalledTimes(2);
    const clip = (host.writeMidiClip as jest.Mock).mock.calls[0][1] as {
      endTime: number;
      tempo: number;
      notes: Array<{ pitch: number; startBeat: number; durationBeats: number }>;
    };
    expect(clip.endTime).toBe(8); // 4 bars at 120 BPM
    expect(clip.tempo).toBe(BPM);
    expect(clip.notes).toEqual([
      { pitch: 36, startBeat: 0, durationBeats: 4, velocity: 100 },
      { pitch: 38, startBeat: 14, durationBeats: 2, velocity: 90 }, // clamped
    ]);

    // Exact sound + FX chain per member.
    expect(copySnapshot).toHaveBeenCalledTimes(2);
    expect(host.copyTrackFxFrom).toHaveBeenCalledWith('eng-new-1', 'src-v0');
    expect(host.copyTrackFxFrom).toHaveBeenCalledWith('eng-new-2', 'src-v1');

    // Shared 'volume' curve at the adapter's staggered fade-out default (0.35).
    const expectedCurve = buildFadeVolumeCurve(BARS, BPM, 'out', 0.35, 'volume');
    expect(host.setTrackVolumeAutomation).toHaveBeenCalledWith('eng-new-1', expectedCurve);
    expect(host.setTrackVolumeAutomation).toHaveBeenCalledWith('eng-new-2', expectedCurve);

    // Per-member FadeMeta sharing groupId = first copy's dbId.
    const fadeWrites = state.sceneWrites.filter((w) => w.key.endsWith(':fade'));
    expect(fadeWrites.map((w) => w.key)).toEqual(['track:db-new-1:fade', 'track:db-new-2:fade']);
    expect(fadeWrites[0].value).toMatchObject({
      direction: 'out',
      gesture: 'volume',
      sourceTrackDbId: 'src-v0',
      sourceSceneId: 'from-scene',
      sourceName: 'bass-1-v0',
      soundLabel: 'Deep Sub',
      sliderPos: 0.35,
      groupId: 'db-new-1',
      memberIndex: 0,
      memberLabel: 'low',
    });
    expect(fadeWrites[1].value).toMatchObject({ groupId: 'db-new-1', memberIndex: 1, memberLabel: 'offbeats' });

    // Family group metas written for the copies with the NEW anchor id.
    expect(writeGroupMetas).toHaveBeenCalledWith(
      'trans-scene',
      [
        { newDbId: 'db-new-1', member: MEMBERS[0] },
        { newDbId: 'db-new-2', member: MEMBERS[1] },
      ],
      'db-new-1',
      host,
    );
    expect(loadTracks).toHaveBeenCalledWith(true);
  });

  it('a fade-in expands from the TO scene at the staggered 0.65 default', async () => {
    const state: HostState = { createdCount: 0, sceneWrites: [] };
    const host = makeHost(state);
    const { adapter, expandSubject } = makeAdapter();
    const { hook } = renderOps(host, adapter);

    await act(async () => {
      await hook.result.current.handleCreateVerbatimGroupFade(SUBJECT, 'in');
    });

    expect(expandSubject).toHaveBeenCalledWith('to-scene', 'src-v0');
    const expectedCurve = buildFadeVolumeCurve(BARS, BPM, 'in', 0.65, 'volume');
    expect(host.setTrackVolumeAutomation).toHaveBeenCalledWith('eng-new-1', expectedCurve);
  });

  it('rolls back LIFO on a mid-group failure: created tracks deleted, keys cleaned, error rethrown', async () => {
    const state: HostState = { createdCount: 0, sceneWrites: [] };
    const host = makeHost(state, {
      writeMidiClip: jest
        .fn(async () => {})
        .mockImplementationOnce(async () => {})
        .mockImplementationOnce(async () => {
          throw new Error('clip write exploded');
        }),
    });
    const { adapter, writeGroupMetas } = makeAdapter();
    const { hook } = renderOps(host, adapter);

    const caught = await createExpectingError(hook, 'out');
    expect((caught as Error).message).toContain('clip write exploded');

    // Both created tracks deleted, second first (LIFO).
    const deleted = (host.deleteTrack as jest.Mock).mock.calls.map((c) => c[0]);
    expect(deleted).toEqual(['eng-new-2', 'eng-new-1']);
    // Fade + family keys best-effort cleaned per member.
    const cleanedKeys = (host.deleteSceneData as jest.Mock).mock.calls.map((c) => c[1]);
    expect(cleanedKeys).toEqual(
      expect.arrayContaining(['track:db-new-1:fade', 'track:db-new-1:bassVoice', 'track:db-new-2:fade']),
    );
    expect(writeGroupMetas).not.toHaveBeenCalled();
  });

  it('rejects when the group would blow the track budget — before any engine work', async () => {
    const state: HostState = { createdCount: 0, sceneWrites: [] };
    const host = makeHost(state);
    const { adapter } = makeAdapter();
    const { hook } = renderOps(host, adapter, 15); // 15 + 2 members > 16

    const caught = await createExpectingError(hook, 'out');
    expect(caught.message).toMatch(/Not enough track slots/);
    expect(host.createTrack).not.toHaveBeenCalled();
  });

  it('throws when the panel has no transition group adapter', async () => {
    const state: HostState = { createdCount: 0, sceneWrites: [] };
    const host = makeHost(state);
    const { adapter } = makeAdapter({ transitionGroup: undefined });
    (adapter as { transitionGroup?: unknown }).transitionGroup = undefined;
    const { hook } = renderOps(host, adapter);

    const caught = await createExpectingError(hook, 'out');
    expect(caught.message).toMatch(/does not support group fades/);
  });
});

describe('group fade slider + delete', () => {
  const RESOLVED_GROUP: ResolvedGroupFade = {
    groupId: 'db-new-1',
    direction: 'out',
    gesture: 'volume',
    sliderPos: 0.35,
    members: [
      {
        dbId: 'db-new-1',
        meta: {
          direction: 'out',
          gesture: 'volume',
          sourceTrackDbId: 'src-v0',
          sourceSceneId: 'from-scene',
          sourceName: 'bass-1-v0',
          soundLabel: 'Deep Sub',
          sliderPos: 0.35,
          groupId: 'db-new-1',
          memberIndex: 0,
        },
        track: { handle: { id: 'eng-new-1', dbId: 'db-new-1', name: 'a' } },
      },
      {
        dbId: 'db-new-2',
        meta: {
          direction: 'out',
          gesture: 'volume',
          sourceTrackDbId: 'src-v1',
          sourceSceneId: 'from-scene',
          sourceName: 'bass-1-v1',
          soundLabel: 'Deep Sub',
          sliderPos: 0.35,
          groupId: 'db-new-1',
          memberIndex: 1,
        },
        track: { handle: { id: 'eng-new-2', dbId: 'db-new-2', name: 'b' } },
      },
    ] as never,
  };

  it('one change of the group slider is one Undo step: every curve and position goes through the same step', async () => {
    const writes: string[] = [];
    const stepped = makeHost({ createdCount: 0, sceneWrites: [] }, {
      setTrackVolumeAutomation: jest.fn(async (id: string) => { writes.push(`curve ${id}`); }),
      setSceneData: jest.fn(async (_scene: string, key: string) => { writes.push(key); }),
    });
    const host = makeHost({ createdCount: 0, sceneWrites: [] }, {
      asOneUndoStep: jest.fn(() => stepped),
      getAllSceneData: jest.fn(async () => ({
        'track:db-new-1:fade': RESOLVED_GROUP.members[0].meta,
        'track:db-new-2:fade': RESOLVED_GROUP.members[1].meta,
      })),
    });
    const { hook } = renderOps(host, makeAdapter().adapter);
    act(() => hook.result.current.handleGroupFadeSlider(RESOLVED_GROUP, 0.8));
    expect(host.asOneUndoStep).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(writes).toEqual(['curve eng-new-1', 'track:db-new-1:fade', 'curve eng-new-2', 'track:db-new-2:fade']));
    expect(host.setTrackVolumeAutomation).not.toHaveBeenCalled();
    expect(host.setSceneData).not.toHaveBeenCalled();
  });

  it('slider drag re-applies ONE new curve per member (debounced) and persists sliderPos', async () => {
    const state: HostState = { createdCount: 0, sceneWrites: [] };
    const host = makeHost(state, {
      getAllSceneData: jest.fn(async () => ({
        'track:db-new-1:fade': RESOLVED_GROUP.members[0].meta,
        'track:db-new-2:fade': RESOLVED_GROUP.members[1].meta,
      })),
    });
    const { adapter } = makeAdapter();
    const { hook, setFadesMeta } = renderOps(host, adapter);

    act(() => {
      hook.result.current.handleGroupFadeSlider(RESOLVED_GROUP, 0.7);
    });
    // Optimistic meta patch fires immediately.
    expect(setFadesMeta).toHaveBeenCalled();

    // Debounced engine apply lands (~200ms).
    await waitFor(() => expect(host.setTrackVolumeAutomation).toHaveBeenCalledTimes(2));
    const expectedCurve = buildFadeVolumeCurve(BARS, BPM, 'out', 0.7, 'volume');
    expect(host.setTrackVolumeAutomation).toHaveBeenCalledWith('eng-new-1', expectedCurve);
    expect(host.setTrackVolumeAutomation).toHaveBeenCalledWith('eng-new-2', expectedCurve);
    await waitFor(() => {
      const persisted = state.sceneWrites.filter((w) => w.key.endsWith(':fade'));
      expect(persisted).toHaveLength(2);
      expect(persisted.every((w) => (w.value as { sliderPos: number }).sliderPos === 0.7)).toBe(true);
    });
  });

  it('deleting a group fade, a crossfade or a fade is one Undo step: every layer goes through the same step', async () => {
    const [first, second] = RESOLVED_GROUP.members.map((m) => m.track);
    const deletions: [string, (ops: ReturnType<typeof useTransitionOps>) => Promise<void>, string[]][] = [
      ['group fade', (ops) => ops.handleGroupFadeDelete(RESOLVED_GROUP), ['eng-new-1', 'eng-new-2']],
      ['crossfade', (ops) => ops.handleCrossfadeDelete({ groupId: 'x', origin: first, target: second } as never), ['eng-new-1', 'eng-new-2']],
      ['fade', (ops) => ops.handleFadeDelete({ dbId: 'db-new-1', track: first } as never), ['eng-new-1']],
    ];
    for (const [what, remove, gone] of deletions) {
      const stepped = makeHost({ createdCount: 0, sceneWrites: [] });
      const host = makeHost({ createdCount: 0, sceneWrites: [] }, { asOneUndoStep: jest.fn(() => stepped) });
      const { hook } = renderOps(host, makeAdapter().adapter);
      await act(() => remove(hook.result.current));
      expect([what, (host.asOneUndoStep as jest.Mock).mock.calls.length]).toEqual([what, 1]);
      expect([what, (stepped.deleteTrack as jest.Mock).mock.calls.map((c) => c[0])]).toEqual([what, gone]);
      expect(stepped.deleteSceneData).toHaveBeenCalled();
      expect(host.deleteTrack).not.toHaveBeenCalled();
      expect(host.deleteSceneData).not.toHaveBeenCalled();
    }
  });

  it('delete removes every member track + fade AND family keys, prunes state', async () => {
    const state: HostState = { createdCount: 0, sceneWrites: [] };
    const host = makeHost(state);
    const { adapter } = makeAdapter();
    const { hook, setFadesMeta, setTracks } = renderOps(host, adapter);

    await act(async () => {
      await hook.result.current.handleGroupFadeDelete(RESOLVED_GROUP);
    });

    const deleted = (host.deleteTrack as jest.Mock).mock.calls.map((c) => c[0]);
    expect(deleted).toEqual(['eng-new-1', 'eng-new-2']);
    const cleanedKeys = (host.deleteSceneData as jest.Mock).mock.calls.map((c) => c[1]);
    expect(cleanedKeys).toEqual(
      expect.arrayContaining([
        'track:db-new-1:fade',
        'track:db-new-1:bassVoice',
        'track:db-new-2:fade',
        'track:db-new-2:bassVoice',
      ]),
    );
    expect(setFadesMeta).toHaveBeenCalled();
    expect(setTracks).toHaveBeenCalled();
    expect((host.showToast as jest.Mock).mock.calls.some((c) => c[1] === 'Fade removed')).toBe(true);
  });
});
