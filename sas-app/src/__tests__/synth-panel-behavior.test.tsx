/**
 * SYNTH PANEL BEHAVIOR PIN (Phase 0 of the generator-panel-core extraction).
 *
 * Renders the REAL SynthGeneratorPanel SOURCE from the sibling repo
 * (../../../sas-synth-plugin — precedent: sdk-parity.test.ts and
 * LevelMeter.compact.test.tsx import sibling-repo source) against the
 * scriptable mock host, and pins:
 *
 *   1. TrackRow props (snapshot) for a two-track fixture
 *   2. host-call SEQUENCE of the generate pipeline
 *   3. scene-data key discipline (always `track:<dbId>:…`, never engine ids)
 *   4. the shuffle exclude-cycle + exhausted-reset contract
 *   5. crossfade-pair grouping + member exclusion from normal rows
 *   6. TransitionDesigner mounted-but-HIDDEN invariant in Tracks view
 *   7. stale-scene guard (out-of-order load resolution)
 *   8. render gates (no scene / no contract) + agent-mutation debounce reload
 *
 * These tests MUST pass unchanged — including the snapshot — after the panel
 * is rewritten onto the SDK panel-core (Phase 2). Do not "update" the
 * snapshot to make Phase 2 pass; a diff here means the refactor changed
 * behavior.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import React from 'react';
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react';
import {
  createMockPluginHost,
  assertSceneDataKeysUseDbIds,
  type MockPluginHost,
  type MockTrackHandle,
} from './helpers/mock-plugin-host';

// Re-point the SDK package at its SOURCE barrel so the panel-core's internal
// component imports resolve as separate modules we can stub individually (the
// bundled dist references TrackRow lexically — unmockable at package level).
jest.mock('@signalsandsorcery/plugin-sdk', () =>
  jest.requireActual('../../../sas-plugin-sdk/src/index'),
);
jest.mock('../../../sas-plugin-sdk/src/components/TrackRow', () => ({
  TrackRow: jest.requireActual('./helpers/sdk-component-stubs').StubTrackRow,
}));
jest.mock('../../../sas-plugin-sdk/src/components/CrossfadeTrackRow', () => ({
  CrossfadeTrackRow: jest.requireActual('./helpers/sdk-component-stubs').StubCrossfadeTrackRow,
}));
jest.mock('../../../sas-plugin-sdk/src/components/FadeTrackRow', () => ({
  FadeTrackRow: jest.requireActual('./helpers/sdk-component-stubs').StubFadeTrackRow,
}));
jest.mock('../../../sas-plugin-sdk/src/components/TransitionDesigner', () => ({
  TransitionDesigner: jest.requireActual('./helpers/sdk-component-stubs').StubTransitionDesigner,
}));
jest.mock('../../../sas-plugin-sdk/src/components/ImportTrackModal', () => ({
  ImportTrackModal: jest.requireActual('./helpers/sdk-component-stubs').StubImportTrackModal,
}));
jest.mock('../../../sas-plugin-sdk/src/components/SorceryProgressBar', () => ({
  SorceryProgressBar: jest.requireActual('./helpers/sdk-component-stubs').StubSorceryProgressBar,
  calculateTimeBasedTarget: () => 0,
}));

// The panel import binds the mocks above (jest.mock is hoisted).
import SynthGeneratorPanel from '../../../sas-synth-plugin/SynthGeneratorPanel';
import {
  trackRowRenders,
  resetSdkStubRecorders,
} from './helpers/sdk-component-stubs';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const H1: MockTrackHandle = { id: 'eng-1', dbId: 'db-1', name: 'synth-alpha' };
const H2: MockTrackHandle = {
  id: 'eng-2',
  dbId: 'db-2',
  name: 'synth-beta',
  role: 'pads',
  prompt: 'from tracks table',
};
const H3: MockTrackHandle = { id: 'eng-3', dbId: 'db-3', name: 'synth-gamma', role: 'keys' };

interface PanelPropsOverrides {
  activeSceneId?: string | null;
  sceneContext?: Record<string, unknown> | undefined;
}

function panelProps(mock: MockPluginHost, overrides: PanelPropsOverrides = {}): Record<string, unknown> {
  return {
    host: mock.host,
    activeSceneId: 'activeSceneId' in overrides ? overrides.activeSceneId : 'scene-1',
    isAuthenticated: true,
    isConnected: true,
    sceneContext:
      'sceneContext' in overrides ? overrides.sceneContext : { hasContract: true, sceneType: 'scene' },
    isExpanded: true,
  };
}

function renderPanel(mock: MockPluginHost, overrides: PanelPropsOverrides = {}) {
  const props = panelProps(mock, overrides);
  return render(<SynthGeneratorPanel {...(props as any)} />);
}

/** Replace functions with '[fn]' recursively so snapshots are stable. */
function sanitize(value: unknown): unknown {
  if (typeof value === 'function') return '[fn]';
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // The host handle rides through TrackRow props (externalFxHost) so the
      // drawer's self-contained FX section can reach it. Collapse it to a
      // token — this pin guards TrackRow PROP drift; host-SURFACE drift is
      // the coverage ledger's job (plugin-host-coverage.test.ts), and
      // serializing its method map would re-break this snapshot on every
      // new host method.
      out[k] = k === 'externalFxHost' && v ? '[host]' : sanitize(v);
    }
    return out;
  }
  return value;
}

function lastRenderByTrackId(): Map<string, Record<string, any>> {
  const m = new Map<string, Record<string, any>>();
  for (const r of trackRowRenders) m.set(r.track.id as string, r);
  return m;
}

function invocationOrder(fn: jest.Mock): number {
  expect(fn.mock.invocationCallOrder.length).toBeGreaterThan(0);
  return fn.mock.invocationCallOrder[0];
}

async function flush(): Promise<void> {
  await act(async () => {});
}

beforeEach(() => {
  resetSdkStubRecorders();
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// 1+3. Load, hydrate, backfill, and pin TrackRow props
// ---------------------------------------------------------------------------

describe('load + TrackRow props pin', () => {
  it('renders both tracks, hydrates prompts (scene-data first, tracks-table fallback with backfill), and pins props', async () => {
    const mock = createMockPluginHost({
      handles: [H1, H2],
      sceneData: { 'track:db-1:prompt': 'dark roller' },
      trackInfo: { 'eng-1': { hasMidi: true, muted: true } },
    });
    renderPanel(mock);

    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
    expect(screen.getByTestId('stub-trackrow-eng-2')).toBeTruthy();

    // H2 had no scene-data prompt — the tracks-table fallback must backfill it.
    await waitFor(() =>
      expect(mock.host.setSceneData).toHaveBeenCalledWith('scene-1', 'track:db-2:prompt', 'from tracks table'),
    );

    const last = lastRenderByTrackId();
    expect(last.get('eng-1')!.prompt).toBe('dark roller');
    expect(last.get('eng-2')!.prompt).toBe('from tracks table');
    // Meters degrade when the host lacks getTrackLevels.
    expect(last.get('eng-1')!.levels).toBeUndefined();

    // THE PIN: these two snapshots must survive the Phase-2 rewrite unchanged.
    expect(sanitize(last.get('eng-1'))).toMatchSnapshot('trackrow-props-eng-1');
    expect(sanitize(last.get('eng-2'))).toMatchSnapshot('trackrow-props-eng-2');

    assertSceneDataKeysUseDbIds(mock, ['db-1', 'db-2']);
  });

  it('shows the section container test-id', async () => {
    const mock = createMockPluginHost({ handles: [H1] });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('synth-section')).toBeTruthy());
  });
});

// ---------------------------------------------------------------------------
// 8. Render gates
// ---------------------------------------------------------------------------

describe('render gates', () => {
  it('renders the no-scene placeholder when activeSceneId is null', () => {
    const mock = createMockPluginHost();
    renderPanel(mock, { activeSceneId: null });
    expect(screen.getByTestId('no-scene-placeholder-synth')).toBeTruthy();
  });

  it('renders the no-contract placeholder when the scene has no contract', () => {
    const mock = createMockPluginHost();
    renderPanel(mock, { sceneContext: { hasContract: false } });
    expect(screen.getByTestId('no-contract-placeholder-synth')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// 7. Stale-scene guard
// ---------------------------------------------------------------------------

describe('stale-scene guard', () => {
  it('discards an out-of-order load from the previous scene', async () => {
    const mock = createMockPluginHost({ handles: [H1] });
    let releaseFirstLoad!: () => void;
    const firstLoadGate = new Promise<void>((r) => { releaseFirstLoad = r; });
    let adoptCalls = 0;
    mock.host.adoptSceneTracks.mockImplementation(async () => {
      adoptCalls += 1;
      if (adoptCalls === 1) await firstLoadGate; // park the scene-1 load
    });
    mock.host.getPluginTracks.mockImplementation(async () => (adoptCalls >= 2 ? [H2] : [H1]));

    const props = panelProps(mock);
    const { rerender } = render(<SynthGeneratorPanel {...(props as any)} />);
    // Switch scene while the first load is parked on adoptSceneTracks.
    rerender(<SynthGeneratorPanel {...({ ...props, activeSceneId: 'scene-2' } as any)} />);

    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-2')).toBeTruthy());

    // Now let the STALE scene-1 load finish — it must NOT clobber scene-2's tracks.
    act(() => releaseFirstLoad());
    await flush();
    expect(screen.queryByTestId('stub-trackrow-eng-1')).toBeNull();
    expect(screen.getByTestId('stub-trackrow-eng-2')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// 3. Prompt debounce
// ---------------------------------------------------------------------------

describe('prompt persistence', () => {
  it('debounces 500ms and writes the dbId-based key', async () => {
    const mock = createMockPluginHost({ handles: [H1] });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());

    jest.useFakeTimers();
    fireEvent.change(screen.getByTestId('stub-prompt-eng-1'), { target: { value: 'liquid roller' } });
    mock.host.setSceneData.mockClear();

    act(() => { jest.advanceTimersByTime(499); });
    expect(mock.host.setSceneData).not.toHaveBeenCalled();

    act(() => { jest.advanceTimersByTime(2); });
    expect(mock.host.setSceneData).toHaveBeenCalledWith('scene-1', 'track:db-1:prompt', 'liquid roller');
    jest.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// 2. Generate pipeline — exact host-call sequence
// ---------------------------------------------------------------------------

describe('generate pipeline', () => {
  it('runs the pinned host-call sequence and effects', async () => {
    const mock = createMockPluginHost({
      handles: [H1],
      sceneData: { 'track:db-1:prompt': 'dark roller' },
    });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());

    fireEvent.click(screen.getByTestId('stub-generate-eng-1'));
    await waitFor(() => expect(mock.host.shufflePreset).toHaveBeenCalled());

    // Pinned relative order of the pipeline.
    const order = [
      invocationOrder(mock.host.getMusicalContext),
      invocationOrder(mock.host.getGenerationContext),
      invocationOrder(mock.host.classifyPresetCategory),
      invocationOrder(mock.host.generateWithLLM),
      invocationOrder(mock.host.postProcessMidi),
      invocationOrder(mock.host.writeMidiClip),
      invocationOrder(mock.host.setTrackMute),
      invocationOrder(mock.host.setTrackRole),
      invocationOrder(mock.host.shufflePreset),
    ];
    for (let i = 1; i < order.length; i++) {
      expect(order[i]).toBeGreaterThan(order[i - 1]);
    }

    expect(mock.host.getGenerationContext).toHaveBeenCalledWith('eng-1');
    expect(mock.host.classifyPresetCategory).toHaveBeenCalledWith('dark roller');
    const llmArgs = mock.host.generateWithLLM.mock.calls[0][0];
    expect(llmArgs.user).toContain('Classified preset category: Synths');
    expect(llmArgs.user).toContain('User request: "dark roller"');
    expect(mock.host.writeMidiClip).toHaveBeenCalledWith(
      'eng-1',
      expect.objectContaining({ startTime: 0, endTime: (4 * 4 * 60) / 172, tempo: 172 }),
    );
    // Fresh generations mute by default.
    expect(mock.host.setTrackMute).toHaveBeenCalledWith('eng-1', true);
    // Role persisted to scene data (dbId key) AND the tracks table.
    expect(mock.host.setSceneData).toHaveBeenCalledWith('scene-1', 'track:db-1:role', 'bass');
    expect(mock.host.setTrackRole).toHaveBeenCalledWith('eng-1', 'bass');
    expect(mock.host.showToast).toHaveBeenCalledWith('success', 'MIDI generated');

    assertSceneDataKeysUseDbIds(mock, ['db-1']);
  });

  it('skips shufflePreset for custom-instrument tracks', async () => {
    const custom: MockTrackHandle = {
      ...H1,
      instrumentPluginId: 'u-he-diva',
      instrumentName: 'Diva',
    };
    const mock = createMockPluginHost({
      handles: [custom],
      sceneData: { 'track:db-1:prompt': 'dark roller' },
    });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());

    fireEvent.click(screen.getByTestId('stub-generate-eng-1'));
    await waitFor(() => expect(mock.host.writeMidiClip).toHaveBeenCalled());
    await waitFor(() => expect(mock.host.showToast).toHaveBeenCalledWith('success', 'MIDI generated'));
    expect(mock.host.shufflePreset).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 4. Shuffle exclude-cycle
// ---------------------------------------------------------------------------

describe('shuffle cycle', () => {
  it('grows the exclude list and resets on pool exhaustion', async () => {
    const mock = createMockPluginHost({ handles: [H1] });
    mock.host.shufflePreset
      .mockResolvedValueOnce({ presetName: 'P1', presetCategory: 'C' })
      .mockRejectedValueOnce(new Error('No presets available for category'))
      .mockResolvedValueOnce({ presetName: 'P2', presetCategory: 'C' });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());

    fireEvent.click(screen.getByTestId('stub-shuffle-eng-1'));
    await waitFor(() => expect(mock.host.shufflePreset).toHaveBeenCalledTimes(1));
    // 3rd arg since SDK 2.44.0: the live prompt rides along for semantic
    // retrieval (H1 has no prompt, so it's empty — host treats '' as absent).
    expect(mock.host.shufflePreset.mock.calls[0]).toEqual(['eng-1', [], { description: '' }]);
    // Lazy-seed captured the pre-shuffle preset into history.
    expect(mock.host.getPluginState).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('stub-shuffle-eng-1'));
    await waitFor(() => expect(mock.host.shufflePreset).toHaveBeenCalledTimes(3));
    // Second click excluded P1; exhaustion wiped the deck and retried empty.
    expect(mock.host.shufflePreset.mock.calls[1]).toEqual(['eng-1', ['P1'], { description: '' }]);
    expect(mock.host.shufflePreset.mock.calls[2]).toEqual(['eng-1', [], { description: '' }]);
    expect(mock.host.showToast).not.toHaveBeenCalledWith('error', 'Shuffle failed', expect.anything());
  });
});

it('persists distinct Synth history states and retries the selected entry after remount', async () => {
  const stateA = 'AQE=';
  const stateB = 'AgI=';
  const instrumentId = 'vst3:00112233445566778899aabbccddeeff';
  const instrument = { name: 'Surge XT', index: 2, role: 'instrument', type: 'Internal', instrumentId };
  const mock = createMockPluginHost({ handles: [H1] });
  mock.host.getTrackPlugins.mockResolvedValue([instrument]);
  mock.host.getPluginState.mockResolvedValueOnce(stateA).mockResolvedValueOnce(stateB);
  mock.host.shufflePreset.mockResolvedValueOnce({ presetName: 'Preset B', presetCategory: 'Synths' });
  const historyKey = 'track:db-1:soundHistory';
  const first = renderPanel(mock);
  await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
  await act(async () => { fireEvent.click(screen.getByTestId('stub-shuffle-eng-1')); });

  const firstRow = () => lastRenderByTrackId().get('eng-1')!;
  const descriptors = [stateA, stateB].map((state) => ({ state, stateType: 'valuetree', instrumentId }));
  expect(firstRow().soundHistory.map((entry: { descriptor: unknown }) => entry.descriptor)).toEqual(descriptors);
  expect(firstRow().soundHistoryCursor).toBe(1);

  await act(async () => { firstRow().onRestoreSound(0); });
  expect(firstRow().soundHistoryCursor).toBe(0);
  await act(async () => { firstRow().onRestoreSound(1); });
  expect(firstRow().soundHistoryCursor).toBe(1);
  expect(mock.host.setPluginState.mock.calls).toEqual([['eng-1', 2, stateA], ['eng-1', 2, stateB]]);
  expect(mock.host.setRawPluginState).not.toHaveBeenCalled();

  const sceneData = { [historyKey]: JSON.parse(JSON.stringify(mock.sceneData[historyKey])) };
  expect(sceneData[historyKey]).toMatchObject({ entries: descriptors.map((descriptor) => ({ descriptor })), cursor: 1 });
  first.unmount();
  const reopened = createMockPluginHost({ handles: [{ ...H1, id: 'eng-reopened' }], sceneData });
  reopened.host.getTrackPlugins.mockResolvedValue([{ ...instrument, index: 3 }]);
  renderPanel(reopened);
  const reopenedRow = () => lastRenderByTrackId().get('eng-reopened')!;
  await waitFor(() => expect(reopenedRow()?.soundHistoryCursor).toBe(1));
  expect(reopenedRow().soundHistory.map((entry: { descriptor: unknown }) => entry.descriptor)).toEqual(descriptors);
  expect(reopenedRow().retryCurrentSound).toBe(true);
  expect(reopened.host.setPluginState).not.toHaveBeenCalled();

  reopened.host.setPluginState.mockRejectedValueOnce(new Error('Synthetic state setter failure'));
  await act(async () => { reopenedRow().onRestoreSound(1); });
  expect(reopened.host.showToast).toHaveBeenCalledWith('error', 'Preset restore failed', 'Synthetic state setter failure');
  expect(reopenedRow().soundHistoryCursor).toBe(1);
  await act(async () => { reopenedRow().onRestoreSound(1); });
  expect(reopened.host.setPluginState.mock.calls).toEqual([
    ['eng-reopened', 3, stateB], ['eng-reopened', 3, stateB],
  ]);
  expect(reopenedRow().soundHistoryCursor).toBe(1);
  expect(reopened.host.setSceneData.mock.calls.filter(([, key]) => key === historyKey)).toEqual([]);
});

it('records an imported Synth preset only after the target state applies', async () => {
  const historyKey = 'track:db-1:soundHistory';
  const instrumentId = 'vst3:00112233445566778899aabbccddeeff';
  const descriptorA = { state: 'AQE=', stateType: 'valuetree', instrumentId };
  const descriptorB = { state: 'AgI=', stateType: 'valuetree', instrumentId };
  const entryA = { label: 'Preset A', descriptor: descriptorA };
  const entryB = { label: 'Preset B', descriptor: descriptorB };
  const mock = createMockPluginHost({
    handles: [H1],
    sceneData: { [historyKey]: { entries: [entryA], cursor: 0 } },
  });
  const instrument = { name: 'Surge XT', index: 2, role: 'instrument', type: 'Internal', instrumentId };
  mock.host.getTrackPlugins.mockResolvedValue([instrument]);
  mock.host.getTrackSound.mockResolvedValue({ kind: 'preset', ...descriptorB, label: entryB.label });
  let finishApply!: () => void;
  mock.host.setPluginState.mockReturnValueOnce(new Promise<void>((resolve) => {
    finishApply = resolve;
  }));

  renderPanel(mock);
  const row = () => lastRenderByTrackId().get(H1.id)!;
  await waitFor(() => expect(row()?.soundHistoryCursor).toBe(0));
  let importPending: Promise<void> | undefined;
  await act(async () => {
    importPending = row().onImportPick({ sourceTrackDbId: 'donor-db', trackName: 'Donor', sceneName: 'Other scene' });
  });
  expect(mock.host.getTrackSound).toHaveBeenCalledWith('donor-db');
  expect(mock.host.setPluginState).toHaveBeenCalledWith(H1.id, 2, descriptorB.state);
  expect(row().soundHistory).toEqual([entryA]);
  expect(row().soundHistoryCursor).toBe(0);
  expect(mock.host.setSceneData.mock.calls.filter(([, key]) => key === historyKey)).toEqual([]);

  await act(async () => {
    finishApply();
    await importPending;
  });
  expect(row().soundHistory).toEqual([entryA, entryB]);
  expect(row().soundHistoryCursor).toBe(1);
  expect(mock.host.setSceneData.mock.calls.filter(([, key]) => key === historyKey)).toEqual([
    ['scene-1', historyKey, { entries: [entryA, entryB], cursor: 1 }],
  ]);
});

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

describe('delete track', () => {
  it('deletes the track and cleans the dbId prompt key', async () => {
    const mock = createMockPluginHost({ handles: [H1, H2] });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());

    fireEvent.click(screen.getByTestId('stub-delete-eng-1'));
    await waitFor(() => expect(mock.host.deleteTrack).toHaveBeenCalledWith('eng-1'));
    await waitFor(() =>
      expect(mock.host.deleteSceneData).toHaveBeenCalledWith('scene-1', 'track:db-1:prompt'),
    );
    await waitFor(() => expect(screen.queryByTestId('stub-trackrow-eng-1')).toBeNull());
    expect(screen.getByTestId('stub-trackrow-eng-2')).toBeTruthy();

    assertSceneDataKeysUseDbIds(mock, ['db-1', 'db-2']);
  });
});

// ---------------------------------------------------------------------------
// 5. Crossfade pair grouping
// ---------------------------------------------------------------------------

describe('crossfade pair grouping', () => {
  const originMeta = {
    groupId: 'db-1',
    slot: 'origin',
    partnerDbId: 'db-2',
    sourceTrackDbId: 'src-origin',
    sourceSceneId: 'sA',
    sourceName: 'Bass A',
    soundLabel: 'Sub',
    sliderPos: 0.5,
  };
  const targetMeta = {
    groupId: 'db-1',
    slot: 'target',
    partnerDbId: 'db-1',
    sourceTrackDbId: 'src-target',
    sourceSceneId: 'sB',
    sourceName: 'Bass B',
    soundLabel: 'Reese',
    sliderPos: 0.5,
  };

  it('groups complete pairs into a CrossfadeTrackRow and excludes members from normal rows', async () => {
    const mock = createMockPluginHost({
      handles: [H1, H2, H3],
      sceneData: {
        'track:db-1:crossfade': originMeta,
        'track:db-2:crossfade': targetMeta,
      },
    });
    renderPanel(mock);

    await waitFor(() => expect(screen.getByTestId('stub-crossfade-row-eng-1')).toBeTruthy());
    // Members do NOT render standalone rows; the unrelated track does.
    expect(screen.queryByTestId('stub-trackrow-eng-1')).toBeNull();
    expect(screen.queryByTestId('stub-trackrow-eng-2')).toBeNull();
    expect(screen.getByTestId('stub-trackrow-eng-3')).toBeTruthy();
  });

  it('leaves a half-broken pair (missing partner) rendering as a normal row', async () => {
    const mock = createMockPluginHost({
      handles: [H1, H3],
      sceneData: { 'track:db-1:crossfade': originMeta },
    });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
    expect(screen.queryByTestId('stub-crossfade-row-eng-1')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5b. Alt-track groups (SDK 2.66.0)
// ---------------------------------------------------------------------------

describe('alt-track groups', () => {
  // FRESH per test: the mock host mutates handle objects the way the real
  // host mutates track rows, so sharing fixtures would leak grouping state
  // between cases.
  const grouped = (): [MockTrackHandle, MockTrackHandle] => [
    { ...H1, altGroupId: 'g1', altGroupOrder: 0 },
    { ...H2, altGroupId: 'g1', altGroupOrder: 1 },
  ];

  it('stacks members in one bracket and keeps them out of the normal row list', async () => {
    const [A1, A2] = grouped();
    const mock = createMockPluginHost({ handles: [A1, A2, H3] });
    renderPanel(mock);

    const bracket = await screen.findByTestId('sdk-alt-group-g1');
    // Both members render INSIDE the bracket…
    expect(within(bracket).getByTestId('stub-trackrow-eng-1')).toBeTruthy();
    expect(within(bracket).getByTestId('stub-trackrow-eng-2')).toBeTruthy();
    // …and exactly once overall (no duplicate loose row).
    expect(screen.getAllByTestId('stub-trackrow-eng-1')).toHaveLength(1);
    // The ungrouped track stays a normal row outside the bracket.
    expect(within(bracket).queryByTestId('stub-trackrow-eng-3')).toBeNull();
    expect(screen.getByTestId('stub-trackrow-eng-3')).toBeTruthy();
  });

  it('marks the UNMUTED member as the one playing this loop', async () => {
    // Rotation is engine-only muting, so the ● must follow runtime state
    // rather than any panel-local notion of whose turn it is.
    const [A1, A2] = grouped();
    const mock = createMockPluginHost({
      handles: [A1, A2],
      trackInfo: { 'eng-1': { muted: true }, 'eng-2': { muted: false } },
    });
    renderPanel(mock);

    await screen.findByTestId('sdk-alt-group-g1');
    await waitFor(() =>
      expect(screen.getByTestId('sdk-alt-active-db-2').getAttribute('title')).toBe(
        'Playing this loop',
      ),
    );
    expect(screen.getByTestId('sdk-alt-active-db-1').getAttribute('title')).toContain('Silent');
  });

  it('with a host that sends waiting, the dot reads it and Mute stays the musician\'s own', async () => {
    const [A1, A2] = grouped();
    const mock = createMockPluginHost({
      handles: [A1, A2],
      trackInfo: { 'eng-1': { muted: false, waiting: true }, 'eng-2': { muted: false, waiting: false } },
    });
    renderPanel(mock);
    await screen.findByTestId('sdk-alt-group-g1');
    await waitFor(() => expect(screen.getByTestId('sdk-alt-active-db-2').getAttribute('title')).toBe('Playing this loop'));
    expect(screen.getByTestId('sdk-alt-active-db-1').getAttribute('title')).toContain('waiting its turn');
  });

  it('renders no bracket for a singleton group', async () => {
    const [A1] = grouped();
    const mock = createMockPluginHost({ handles: [A1, H3] });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
    expect(screen.queryByTestId('sdk-alt-group-g1')).toBeNull();
  });

  it('offers only groupable siblings in the drawer section and groups through the host', async () => {
    const other = { ...H3, altGroupId: 'other-group', altGroupOrder: 0 };
    const mock = createMockPluginHost({ handles: [H1, H2, other] });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());

    const row = lastRenderByTrackId().get('eng-1')!;
    // Self excluded; a member of ANOTHER group excluded (the host would
    // reject it); the free sibling offered.
    expect(row.altTracks.candidates.map((c: any) => c.trackId)).toEqual(['eng-2']);
    expect(row.altTracks.members).toEqual([]);

    await act(async () => {
      row.altTracks.onGroup('eng-2');
    });
    expect(mock.host.groupTrackAlternatives).toHaveBeenCalledWith(['eng-1', 'eng-2']);
    // Grouping reloads, so the bracket appears without a manual refresh.
    await waitFor(() => expect(screen.getByTestId('sdk-alt-group-alt-group-eng-1-eng-2')).toBeTruthy());
  });

  it('ungroups from the drawer and dissolves the pair', async () => {
    const [A1, A2] = grouped();
    const mock = createMockPluginHost({ handles: [A1, A2] });
    renderPanel(mock);
    await screen.findByTestId('sdk-alt-group-g1');

    const row = lastRenderByTrackId().get('eng-1')!;
    expect(row.altTracks.members.map((m: any) => m.trackId)).toEqual(['eng-1', 'eng-2']);

    await act(async () => {
      row.altTracks.onUngroup();
    });
    expect(mock.host.removeTrackAlternative).toHaveBeenCalledWith('eng-1');
    await waitFor(() => expect(screen.queryByTestId('sdk-alt-group-g1')).toBeNull());
  });

  it('pins and unpins a group through the host', async () => {
    const [A1, A2] = grouped();
    const mock = createMockPluginHost({ handles: [A1, A2] });
    renderPanel(mock);
    const pin = await screen.findByTestId('sdk-alt-group-pin-g1');
    expect(pin.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      fireEvent.click(pin);
    });
    expect(mock.host.setAltGroupPinned).toHaveBeenCalledWith('g1', true);
    await waitFor(() =>
      expect(screen.getByTestId('sdk-alt-group-pin-g1').getAttribute('aria-pressed')).toBe('true'),
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('sdk-alt-group-pin-g1'));
    });
    expect(mock.host.setAltGroupPinned).toHaveBeenLastCalledWith('g1', false);
  });
});

// ---------------------------------------------------------------------------
// 6. TransitionDesigner mounted-but-hidden
// ---------------------------------------------------------------------------

describe('transition designer invariant', () => {
  it('keeps the designer MOUNTED but css-hidden while the Tracks view is active', async () => {
    const mock = createMockPluginHost({ handles: [H1] });
    renderPanel(mock, {
      sceneContext: {
        hasContract: true,
        sceneType: 'transition',
        transitionFromSceneId: 'sA',
        transitionToSceneId: 'sB',
      },
    });
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());

    const designer = screen.getByTestId('synth-transition-designer');
    expect(designer).toBeTruthy();
    expect(designer.parentElement?.className).toBe('hidden');
  });
});

// ---------------------------------------------------------------------------
// 8. Agent-mutation debounced reload
// ---------------------------------------------------------------------------

describe('agent-mutation reload', () => {
  it('coalesces mutations into one reload after 500ms', async () => {
    const mock = createMockPluginHost({ handles: [H1] });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());

    jest.useFakeTimers();
    mock.host.adoptSceneTracks.mockClear();
    act(() => {
      mock.fire.agentMutation();
      mock.fire.agentMutation();
      mock.fire.agentMutation();
    });
    act(() => { jest.advanceTimersByTime(499); });
    expect(mock.host.adoptSceneTracks).not.toHaveBeenCalled();

    act(() => { jest.advanceTimersByTime(2); });
    expect(mock.host.adoptSceneTracks).toHaveBeenCalledTimes(1);
    jest.useRealTimers();
  });
});
