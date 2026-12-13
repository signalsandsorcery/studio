/**
 * Linked-sound broadcast (SDK 2.48.0 "🔗 Apply All") — panel-core behavior
 * against the REAL SDK source with a minimal test adapter:
 *
 *   1. a shuffle on one track applies the SAME descriptor to every
 *      broadcastTargets sibling (lazy-seeded + recorded history, durable
 *      identity persisted for source AND targets)
 *   2. a History-tab restore broadcasts the restored entry
 *   3. one failing target → warning toast, the other target still lands
 *   4. adapters WITHOUT broadcastTargets produce zero extra calls
 *   5. a Pick-tab instrument swap loads the SAME plugin on every sibling
 *   6. preset broadcasts skip siblings whose instrument differs from the
 *      source's (a Surge blob must not land on a custom instrument)
 *   7. the one-shot sync (→ All) pushes a patch loaded INSIDE a custom
 *      plugin's own editor (no change event) to all same-plugin siblings
 *
 * The "engine" here is a Map<engineId, state> mutated by applySound and read
 * by captureSoundDescriptor, so lazy-seeds capture each sibling's own old
 * sound exactly like the real Surge adapter would.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import React from 'react';
import { render, waitFor, fireEvent, act } from '@testing-library/react';
import {
  createMockPluginHost,
  type MockTrackHandle,
} from './helpers/mock-plugin-host';

jest.mock('@signalsandsorcery/plugin-sdk', () =>
  jest.requireActual('../../../sas-plugin-sdk/src/index'),
);
jest.mock('../../../sas-plugin-sdk/src/components/TrackRow', () => ({
  TrackRow: jest.requireActual('./helpers/sdk-component-stubs').StubTrackRow,
}));
jest.mock('../../../sas-plugin-sdk/src/components/TransitionDesigner', () => ({
  TransitionDesigner: jest.requireActual('./helpers/sdk-component-stubs').StubTransitionDesigner,
}));
jest.mock('../../../sas-plugin-sdk/src/components/SorceryProgressBar', () => ({
  SorceryProgressBar: jest.requireActual('./helpers/sdk-component-stubs').StubSorceryProgressBar,
  calculateTimeBasedTarget: () => 0,
}));

import {
  GeneratorPanelShell,
  useGeneratorPanelCore,
  type GeneratorPanelAdapter,
} from '@signalsandsorcery/plugin-sdk';
import { trackRowRenders, resetSdkStubRecorders } from './helpers/sdk-component-stubs';

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const HA: MockTrackHandle = { id: 'eng-a', dbId: 'db-a', name: 'voice-a' };
const HB: MockTrackHandle = { id: 'eng-b', dbId: 'db-b', name: 'voice-b' };
const HC: MockTrackHandle = { id: 'eng-c', dbId: 'db-c', name: 'voice-c' };

interface Rig {
  mock: ReturnType<typeof createMockPluginHost>;
  engineSound: Map<string, string>;
  applySound: jest.Mock;
  persistDescriptor: jest.Mock;
  captureSoundDescriptor: jest.Mock;
}

function makeAdapter(
  rig: Rig,
  opts: { withBroadcast?: boolean; instrumentPicker?: boolean } = {},
): GeneratorPanelAdapter {
  const { engineSound } = rig;
  rig.applySound = jest.fn(async (trackId: string, descriptor: unknown) => {
    engineSound.set(trackId, (descriptor as { state: string }).state);
  });
  rig.captureSoundDescriptor = jest.fn(async (trackId: string) => ({
    descriptor: { state: engineSound.get(trackId) ?? 'EMPTY' },
  }));
  rig.persistDescriptor = jest.fn(async () => {});
  return {
    identity: {
      familyKey: 'linktest',
      familyLabel: 'LinkTest',
      trackNamePrefix: 'linktest',
      logTag: 'LinkTestPanel',
      accentColor: '#FFFFFF',
      transitionAccentColor: '#FFFFFF',
      placeholderAccentColor: '#FFFFFF',
      maxTracks: 8,
      estimatedGenerationMs: 1000,
    },
    features: {
      instrumentPicker: opts.instrumentPicker ?? false,
      bulkComposePlaceholders: false,
      exportMidi: false,
      transitionDesigner: false,
      importTracks: false,
    },
    createTrackOptions: () => ({}),
    buildSystemPrompt: () => 'sys',
    parseNotesResponse: () => [],
    sound: {
      applySound: rig.applySound as any,
      captureSoundDescriptor: rig.captureSoundDescriptor as any,
      copySnapshot: jest.fn(async () => 'label') as any,
      descriptorFromSnapshot: (snap: any) => ({ state: snap.state }),
      acceptedSnapshotKind: 'preset',
      historyMax: 12,
      importSoundLabel: 'Import Preset',
      importNoun: 'preset',
      previousSoundLabel: 'Previous preset',
      persistDescriptor: rig.persistDescriptor as any,
      ...(opts.withBroadcast === false
        ? {}
        : {
            broadcastTargets: async () => [
              // Source included on purpose — the core must filter it out.
              { engineId: 'eng-a', dbId: 'db-a', label: 'voice-a' },
              { engineId: 'eng-b', dbId: 'db-b', label: 'voice-b' },
              { engineId: 'eng-c', dbId: 'db-c', label: 'voice-c' },
            ],
          }),
    },
    shuffle: {
      shuffle: async (track: any) => {
        engineSound.set(track.handle.id, 'NEW');
        return { appliedName: 'NewPatch' };
      },
      isExhaustedError: () => false,
    },
    generation: { generate: async () => {} },
  } as unknown as GeneratorPanelAdapter;
}

let lastCore: any = null;

function TestPanel({ ui, adapter }: { ui: any; adapter: GeneratorPanelAdapter }): React.ReactElement {
  const core = useGeneratorPanelCore({ ui, adapter });
  lastCore = core;
  return <GeneratorPanelShell core={core} />;
}

function makeRig(): Rig {
  const rig = {
    mock: createMockPluginHost({ handles: [HA, HB, HC] }),
    engineSound: new Map<string, string>([
      ['eng-a', 'OLD-a'],
      ['eng-b', 'OLD-b'],
      ['eng-c', 'OLD-c'],
    ]),
  } as Rig;
  return rig;
}

function renderRig(rig: Rig, adapter: GeneratorPanelAdapter) {
  const ui = {
    host: rig.mock.host,
    activeSceneId: 'scene-1',
    isAuthenticated: true,
    isConnected: true,
    sceneContext: { hasContract: true, sceneType: 'scene' },
    isExpanded: true,
  };
  return render(<TestPanel ui={ui as any} adapter={adapter} />);
}

function lastPropsFor(engineId: string): Record<string, any> {
  const rows = trackRowRenders.filter((r) => r.track.id === engineId);
  expect(rows.length).toBeGreaterThan(0);
  return rows[rows.length - 1];
}

async function waitForRows(): Promise<void> {
  await waitFor(() => {
    expect(new Set(trackRowRenders.map((r) => r.track.id)).size).toBe(3);
  });
}

beforeEach(() => {
  resetSdkStubRecorders();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('linked-sound broadcast', () => {
  it('shuffle on one track lands the same sound on every sibling with per-track history', async () => {
    const rig = makeRig();
    const { getByTestId } = renderRig(rig, makeAdapter(rig));
    await waitForRows();

    await act(async () => {
      fireEvent.click(getByTestId('stub-shuffle-eng-a'));
    });

    await waitFor(() => {
      // Siblings got the applied descriptor; the source's own apply went
      // through the shuffle adapter, never applySound.
      expect(rig.applySound.mock.calls).toEqual([
        ['eng-b', { state: 'NEW' }],
        ['eng-c', { state: 'NEW' }],
      ]);
    });
    // Durable identity persisted for the SOURCE and every target.
    expect(rig.persistDescriptor.mock.calls.map((c) => c[0]).sort()).toEqual([
      'eng-a',
      'eng-b',
      'eng-c',
    ]);
    expect(rig.persistDescriptor.mock.calls.every((c) => c[2] === 'NewPatch')).toBe(true);

    // Each sibling's history lazy-seeded with ITS OWN old sound, then the new one.
    await waitFor(() => {
      const b = lastPropsFor('eng-b');
      expect((b.soundHistory as any[]).map((e) => e.label)).toEqual(['Previous preset', 'NewPatch']);
      expect(b.soundHistoryCursor).toBe(1);
    });
    const bHist = lastPropsFor('eng-b').soundHistory as any[];
    expect(bHist[0].descriptor).toEqual({ state: 'OLD-b' });
    expect(bHist[1].descriptor).toEqual({ state: 'NEW' });
    const cHist = lastPropsFor('eng-c').soundHistory as any[];
    expect(cHist[0].descriptor).toEqual({ state: 'OLD-c' });
  });

  it('History restore broadcasts the restored entry to the siblings', async () => {
    const rig = makeRig();
    const { getByTestId } = renderRig(rig, makeAdapter(rig));
    await waitForRows();

    await act(async () => {
      fireEvent.click(getByTestId('stub-shuffle-eng-a'));
    });
    await waitFor(() => expect(rig.applySound).toHaveBeenCalledTimes(2));
    rig.applySound.mockClear();
    rig.persistDescriptor.mockClear();

    // A's history: ['Previous preset' (OLD-a), 'NewPatch' (NEW)] — restore entry 0.
    await waitFor(() => expect(lastPropsFor('eng-a').soundHistory).toHaveLength(2));
    await act(async () => {
      lastPropsFor('eng-a').onRestoreSound(0);
    });

    await waitFor(() => {
      // restoreTo applies to the source via the history hook, THEN the
      // broadcast applies the same entry to both siblings.
      expect(rig.applySound.mock.calls).toEqual([
        ['eng-a', { state: 'OLD-a' }],
        ['eng-b', { state: 'OLD-a' }],
        ['eng-c', { state: 'OLD-a' }],
      ]);
    });
    expect(rig.persistDescriptor.mock.calls.map((c) => c[0]).sort()).toEqual([
      'eng-a',
      'eng-b',
      'eng-c',
    ]);
    expect(rig.persistDescriptor.mock.calls.every((c) => c[2] === 'Previous preset')).toBe(true);
    // Siblings record the restored sound as a NEW entry (their own timeline).
    await waitFor(() => {
      const b = lastPropsFor('eng-b');
      expect((b.soundHistory as any[]).map((e) => e.label)).toEqual([
        'Previous preset',
        'NewPatch',
        'Previous preset',
      ]);
      expect(b.soundHistoryCursor).toBe(2);
    });
  });

  it('a failing target warns and skips without blocking the others', async () => {
    const rig = makeRig();
    const adapter = makeAdapter(rig);
    const { getByTestId } = renderRig(rig, adapter);
    await waitForRows();
    rig.applySound.mockImplementation(async (trackId: string, descriptor: unknown) => {
      if (trackId === 'eng-c') throw new Error('frozen with missing deps');
      rig.engineSound.set(trackId, (descriptor as { state: string }).state);
    });

    await act(async () => {
      fireEvent.click(getByTestId('stub-shuffle-eng-a'));
    });

    await waitFor(() => {
      expect(rig.mock.host.showToast).toHaveBeenCalledWith(
        'warning',
        'Linked sound applied to some parts only',
        expect.stringContaining('voice-c'),
      );
    });
    // B still landed and recorded.
    expect(rig.applySound).toHaveBeenCalledWith('eng-b', { state: 'NEW' });
    const b = lastPropsFor('eng-b');
    expect((b.soundHistory as any[]).map((e: any) => e.label)).toContain('NewPatch');
    // C persisted nothing (persistDescriptor runs only after a successful apply).
    expect(rig.persistDescriptor.mock.calls.map((c) => c[0])).not.toContain('eng-c');
  });

  it('Pick-tab instrument swap loads the same plugin on every sibling', async () => {
    const rig = makeRig();
    renderRig(rig, makeAdapter(rig, { instrumentPicker: true }));
    await waitForRows();
    (rig.mock.host.getTrackInstrument as jest.Mock).mockImplementation(async () => ({
      pluginId: 'VST3-Kontakt',
      name: 'Kontakt 8',
      missing: false,
    }));

    await act(async () => {
      await lastPropsFor('eng-a').onInstrumentSelect('VST3-Kontakt');
    });

    await waitFor(() => {
      expect((rig.mock.host.setTrackInstrument as jest.Mock).mock.calls).toEqual([
        ['eng-a', 'VST3-Kontakt'],
        ['eng-b', 'VST3-Kontakt'],
        ['eng-c', 'VST3-Kontakt'],
      ]);
    });
    // Instrument swaps never touch the sound-history machinery.
    expect(rig.applySound).not.toHaveBeenCalled();
    expect(rig.persistDescriptor).not.toHaveBeenCalled();
  });

  it('preset broadcast skips siblings whose instrument differs from the source', async () => {
    const rig = makeRig();
    // C runs a custom instrument; A (source) and B are default Surge.
    rig.mock = createMockPluginHost({
      handles: [HA, HB, { ...HC, instrumentPluginId: 'VST3-Kontakt', instrumentName: 'Kontakt 8' }],
    });
    const { getByTestId } = renderRig(rig, makeAdapter(rig));
    await waitForRows();

    await act(async () => {
      fireEvent.click(getByTestId('stub-shuffle-eng-a'));
    });

    await waitFor(() => {
      expect(rig.applySound.mock.calls).toEqual([['eng-b', { state: 'NEW' }]]);
    });
    // Skipping by instrument is silent — it is not a failure.
    expect(rig.mock.host.showToast).not.toHaveBeenCalledWith(
      'warning',
      'Linked sound applied to some parts only',
      expect.anything(),
    );
    expect(rig.persistDescriptor.mock.calls.map((c) => c[0]).sort()).toEqual(['eng-a', 'eng-b']);
  });

  it('one-shot sync pushes an editor-made patch change to every same-plugin sibling', async () => {
    const rig = makeRig();
    // All three voices converged on Diva (post instrument-broadcast state).
    rig.mock = createMockPluginHost({
      handles: [HA, HB, HC].map((h) => ({
        ...h,
        instrumentPluginId: 'VST3-Diva',
        instrumentName: 'Diva',
      })),
    });
    renderRig(rig, makeAdapter(rig));
    await waitForRows();

    // The user loads a patch inside Diva's own editor — no host event fires,
    // only the live plugin state changes.
    rig.engineSound.set('eng-a', 'DIVA-PATCH-1');

    await act(async () => {
      await lastCore.handleSyncSoundToGroup('eng-a');
    });

    await waitFor(() => {
      expect(rig.applySound.mock.calls).toEqual([
        ['eng-b', { state: 'DIVA-PATCH-1' }],
        ['eng-c', { state: 'DIVA-PATCH-1' }],
      ]);
    });
    // Durable identity persisted everywhere; history empty → label falls back
    // to the instrument name.
    expect(rig.persistDescriptor.mock.calls.map((c) => c[0]).sort()).toEqual([
      'eng-a',
      'eng-b',
      'eng-c',
    ]);
    expect(rig.persistDescriptor.mock.calls.every((c) => c[2] === 'Diva')).toBe(true);
    const b = lastPropsFor('eng-b');
    expect((b.soundHistory as any[]).map((e: any) => e.label)).toEqual([
      'Previous preset',
      'Diva',
    ]);
  });

  it('adapters without broadcastTargets keep single-track behavior exactly', async () => {
    const rig = makeRig();
    const { getByTestId } = renderRig(rig, makeAdapter(rig, { withBroadcast: false }));
    await waitForRows();

    await act(async () => {
      fireEvent.click(getByTestId('stub-shuffle-eng-a'));
    });

    await waitFor(() => {
      const a = lastPropsFor('eng-a');
      expect((a.soundHistory as any[]).map((e: any) => e.label)).toEqual([
        'Previous preset',
        'NewPatch',
      ]);
    });
    // No sibling applies, no persists, no toast.
    expect(rig.applySound).not.toHaveBeenCalled();
    expect(rig.persistDescriptor).not.toHaveBeenCalled();
    expect(rig.mock.host.showToast).not.toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Linked'),
      expect.anything(),
    );
    const b = lastPropsFor('eng-b');
    expect(b.soundHistory ?? []).toHaveLength(0);
  });
});
