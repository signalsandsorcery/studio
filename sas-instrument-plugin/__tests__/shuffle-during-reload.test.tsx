/**
 * A sound the musician picks while the panel loads its tracks again. What that load read is older than the press, so
 * it must not put the older sound back, on the track or in the history, and the next Shuffle must not repeat it.
 */

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { createSoundEdits } from '../../sas-plugin-sdk/src/panel-core/sound-edits';
import type { PluginHost, PluginTrackHandle, PluginUIProps } from '@signalsandsorcery/plugin-sdk';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fn = (): jest.Mock<any> => jest.fn<any>();

interface Row { onShuffle: () => Promise<void>; instrumentName: string | null; drawerOpen: boolean; onToggleFxDrawer: () => void }
let mockRow: Row | null = null;
const mockSoundEdits = createSoundEdits();
const mockPanelBus: Record<string, unknown> = { supported: false, bus: null };

// Stable across renders: loadTracks lists soundHistory in its deps, so a new
// object per render would re-create loadTracks on every render.
const mockSoundHistory = {
  reset: jest.fn(),
  restore: jest.fn(),
  record: jest.fn(),
  clear: jest.fn(),
  restoreTo: jest.fn(),
  toggleFavorite: jest.fn(),
  list: () => ({ entries: [], cursor: -1 }),
};
const mockReorder = { dragPropsFor: () => ({}) };

// Stable across renders, as the real hook's: loadTracks lists it in its deps. Nothing is unsaved here.
const mockPromptDrafts = {
  type: jest.fn(),
  beginLoad: () => (_dbId: string, loaded: string) => loaded,
  flush: jest.fn(),
  forget: jest.fn(),
};

jest.mock('@signalsandsorcery/plugin-sdk', () => ({
  LoadOrder: class { begin = (): object => ({ overtaken: () => false, shows: () => undefined }); },
  TrackRow: (props: Row) => { mockRow = props; return null; },
  useSoundEdits: () => mockSoundEdits,
  useGenerationStops: () => ({ begin: jest.fn(), stop: jest.fn() }),
  PanelMasterStrip: () => null,
  PanelMasterStripPlace: () => null,
  mySoundsPort: () => undefined,
  ImportTrackModal: () => null,
  CrossfadeTrackRow: () => null,
  TransitionDesigner: () => null,
  FadeTrackRow: () => null,
  SamplePackCTACard: () => null,
  usePanelBus: () => mockPanelBus,
  useAnySolo: () => false,
  usePromptDrafts: () => mockPromptDrafts,
  useSoundHistory: () => mockSoundHistory,
  useTrackReorder: () => mockReorder,
  useTrackLevels: () => null,
  formatConcurrentTracks: () => '',
  parseCrossfadePairs: () => [],
  parseFades: () => [],
  asCrossfadeMeta: () => null,
  asFadeMeta: () => null,
  soundIdentity: () => '',
  buildCrossfadeInpaintPrompt: () => '',
  buildCrossfadeVolumeCurves: () => ({ origin: [], target: [] }),
  buildFadeVolumeCurve: () => [],
  EQUAL_POWER_GAIN: 0.7071,
  panelClipEndSeconds: () => 8,
  panelQuarterNotesPerBar: () => 4,
  panelMeter: () => ({ numerator: 4, denominator: 4 }),
}));

const mockSound = (id: string): object => ({
  categoryId: 'flutes', categoryDisplay: 'Flutes', instrumentId: id, displayName: id, prompt: id, zones: [{ samplePath: `/lib/${id}.wav` }],
});
jest.mock('../src/instrument-resolver', () => ({
  ...(jest.requireActual('../src/instrument-resolver') as object),
  loadLibraries: jest.fn(async () => {
    const all = [mockSound('flute-a'), mockSound('flute-b')];
    return { categories: ['flutes'], byCategory: new Map([['flutes', all]]), all };
  }),
}));

import { InstrumentGeneratorPanel } from '../InstrumentGeneratorPanel';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const saved = { entries: [{ descriptor: mockSound('flute-a'), label: 'flute-a' }], cursor: 0 };

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
  }
}

it('a Shuffle pressed while the panel loads its tracks again keeps its sound', async () => {
  let agentEdited: () => void = () => {};
  let finishLoad: () => void = () => {};
  let playing = '';
  const info = { muted: false, soloed: false, volume: 0.75, pan: 0, hasMidi: true };
  const host: Record<string, any> = {
    isSamplePackCurrent: fn().mockResolvedValue(true),
    getSamplePackInstalledVersion: fn().mockResolvedValue('1'),
    getSamplePackRoot: fn().mockResolvedValue('/lib'),
    onSamplePackProgress: fn().mockReturnValue(() => {}),
    adoptSceneTracks: fn().mockResolvedValue(undefined),
    getPluginTracks: fn().mockResolvedValue([{ id: 't1', name: 't1', dbId: 'db-t1', role: 'flutes' }]),
    // The saved history is the one from before the press in every load.
    getAllSceneData: fn().mockResolvedValue({ 'track:db-t1:soundHistory': saved }),
    getTrackInfo: fn().mockResolvedValue(info),
    setTrackInstrumentSampler: jest.fn(async (_id: string, sound: { name: string }) => { playing = sound.name; }),
    setSceneData: fn().mockResolvedValue(undefined),
    onEngineReady: fn().mockReturnValue(() => {}),
    onTrackStateChange: fn().mockReturnValue(() => {}),
    onAfterAgentMutation: (cb: () => void) => { agentEdited = cb; return () => {}; },
    showToast: fn(),
  };
  const root: Root = createRoot(document.body.appendChild(document.createElement('div')));
  const props = {
    host, activeSceneId: 'scene-1', isAuthenticated: true, isConnected: true, onHeaderContent: () => {},
    onOpenContract: jest.fn(), onExpandSelf: jest.fn(), sceneContext: { hasContract: true, sceneType: 'normal' }, isExpanded: true,
  } as unknown as PluginUIProps;
  await act(async () => { root.render(<InstrumentGeneratorPanel {...props} />); });
  await settle();
  expect(playing).toBe('flute-a');

  host.getTrackInfo.mockImplementationOnce(() => new Promise((resolve) => { finishLoad = () => resolve(info); }));
  mockSoundHistory.restore.mockClear();
  mockSoundHistory.reset.mockClear();
  const loads = host.getTrackInfo.mock.calls.length;
  await act(async () => { agentEdited(); });
  for (let i = 0; i < 50 && host.getTrackInfo.mock.calls.length === loads; i += 1) await settle();
  expect(host.getTrackInfo.mock.calls.length).toBe(loads + 1);
  await act(async () => { await mockRow!.onShuffle(); });
  expect(playing).toBe('flute-b');
  await act(async () => { finishLoad(); });
  await settle();
  expect(playing).toBe('flute-b');
  expect(mockSoundHistory.restore).not.toHaveBeenCalled();
  expect(mockSoundHistory.reset).not.toHaveBeenCalled();

  await act(async () => { await mockRow!.onShuffle(); });
  expect(playing).toBe('flute-a');

  // The scene is gone for a moment: the row comes back as it was.
  const scene = async (activeSceneId: string | null): Promise<void> => {
    await act(async () => { root.render(<InstrumentGeneratorPanel {...props} activeSceneId={activeSceneId} />); });
    await settle();
  };
  await act(async () => { mockRow!.onToggleFxDrawer(); });
  expect(mockRow!.drawerOpen).toBe(true);
  await scene(null);
  mockRow = null;
  await scene('scene-1');
  expect(mockRow!.drawerOpen).toBe(true);
  expect(mockSoundHistory.reset).not.toHaveBeenCalled();
  await scene('scene-2');
  await act(async () => { root.unmount(); });
});
