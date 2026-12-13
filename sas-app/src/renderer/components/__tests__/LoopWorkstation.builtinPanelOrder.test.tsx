/**
 * Tests that LoopWorkstation renders the built-in plugin accordion sections in
 * the order reported by `window.electronAPI.pluginManager.list()` (which the
 * registry sorts by sortOrder — the user's Settings → Plugins ▲/▼ choice,
 * persisted in plugin_panel_order), rather than in fixed JSX position.
 *
 * Also locks in the defensive merge: any built-in panel the registry does not
 * report keeps rendering, appended after the reported ones in default order.
 */

import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { LoopWorkstation } from '../LoopWorkstation';
import { useConnection } from '../../contexts/ConnectionContext';
import { generateChordProgression } from '../../../music-engine/services/chord-progression-generator';

jest.mock('../../contexts/ConnectionContext');
jest.mock('../../contexts/EngineContext', () => ({
  useEngine: jest.fn(() => ({
    setTrackMute: jest.fn(),
    setTrackSolo: jest.fn(),
    setTrackVolume: jest.fn(),
    setTrackPan: jest.fn(),
    playDeck: jest.fn(),
    stopDeck: jest.fn(),
    stopAllDecks: jest.fn(),
    setDeckBPM: jest.fn(),
    refreshState: jest.fn(),
    getTrackState: jest.fn(),
    getDeckState: jest.fn(),
  })),
  useTrackState: jest.fn(() => undefined),
  useAnyTrackSoloed: jest.fn(() => false),
  useDeckState: jest.fn(() => undefined),
}));
jest.mock('../../contexts/DeckContext', () => ({
  useDeck: jest.fn(() => ({
    leftDeck: { deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
    setDeckScene: jest.fn(),
    setDeckOutput: jest.fn(),
    setDeckPlaying: jest.fn(),
    getDeck: jest.fn(() => ({ deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false })),
    isSceneOnDeck: jest.fn(() => null),
    initializeDeckScenes: jest.fn(),
  })),
  DeckProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../store/hooks', () => ({
  useAppSelector: jest.fn(() => ({
    features: {},
    auth: { providerConfig: null },
  })),
  useAppDispatch: jest.fn(() => jest.fn()),
}));
jest.mock('../../../music-engine/services/chord-progression-generator');
jest.mock('../../services/apiKeyValidator', () => ({ APIKeyValidator: jest.fn() }));
jest.mock('../../contexts/ToastContext', () => ({
  useToast: jest.fn(() => ({
    toasts: [],
    showToast: jest.fn(),
    hideToast: jest.fn(),
    clearAllToasts: jest.fn(),
  })),
}));
jest.mock('../../contexts/AudioRoutingContext', () => ({
  useAudioRouting: jest.fn(() => ({
    config: {
      mode: 'solo',
      outputDeviceId: null,
      leftDeckAssignment: 'main',
      rightDeckAssignment: 'cue',
      transitionDeckAssignment: 'main',
      soloOutputPair: { left: 0, right: 1 },
      cueOutputPair: { left: 0, right: 1 },
      masterOutputPair: { left: 2, right: 3 },
    },
    isLoading: false,
    error: null,
    deviceCapabilities: null,
    isSoloMode: true,
    setMode: jest.fn(),
    setOutputDevice: jest.fn(),
    toggleDeckBus: jest.fn(),
    setDeckAssignment: jest.fn(),
    setSoloOutputPair: jest.fn(),
    setChannelPairs: jest.fn(),
    refreshDeviceCapabilities: jest.fn(),
  })),
  AudioRoutingProvider: ({ children }: { children: React.ReactNode }) => children,
}));

interface PluginInfoFixture {
  id: string;
  displayName: string;
  version: string;
  description: string;
  generatorType: string;
  status: string;
  enabled: boolean;
  sortOrder: number;
  builtIn: boolean;
  capabilities: Record<string, unknown>;
  rendererUrl: null;
  sourceUrl: null;
  installMethod: string;
}

function makeBuiltinFixture(id: string, enabled: boolean, sortOrder: number): PluginInfoFixture {
  return {
    id,
    displayName: id,
    version: '1.0.0',
    description: '',
    generatorType: 'midi',
    status: enabled ? 'active' : 'disabled',
    enabled,
    sortOrder,
    builtIn: true,
    capabilities: {},
    rendererUrl: null,
    sourceUrl: null,
    installMethod: 'builtin',
  };
}

function setupElectronAPI(pluginList: PluginInfoFixture[]): jest.Mock {
  const listMock = jest.fn().mockResolvedValue(pluginList);
  const electronAPI = {
    projectBinding: {
      getCurrentProject: jest.fn().mockResolvedValue({
        project: {
          id: 'test-project',
          scenes: [{ id: 'scene1', name: 'Scene 1', position: 0 }],
          activeSceneId: 'scene1',
          currentLoop: {
            chordProgression: { key: { tonic: 'C', mode: 'major' }, chords: ['C', 'F', 'G', 'C'] },
            tracks: [],
          },
          tempo: 120,
        },
      }),
      deleteScene: jest.fn().mockResolvedValue({ success: true, newActiveSceneId: 'scene1' }),
    },
    mcp: { execute: jest.fn().mockResolvedValue({ success: true }) },
    transition: {
      list: jest.fn().mockResolvedValue({ success: true, transitions: [] }),
      delete: jest.fn().mockResolvedValue({ success: true }),
      loadToEngine: jest.fn().mockResolvedValue({ success: true }),
    },
    pluginHost: {
      invoke: jest.fn().mockImplementation((_pluginId: string, method: string) => {
        if (method === 'getPluginTracks') return Promise.resolve([]);
        if (method === 'getAllSceneData' || method === 'settings.getAll') return Promise.resolve({});
        return Promise.resolve(undefined);
      }),
      subscribe: jest.fn().mockReturnValue(() => {}),
    },
    pluginManager: { list: listMock },
  };
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = electronAPI;
  return listMock;
}

/** Document-order list of built-in panel section testids currently rendered. */
function renderedPanelTestIds(): string[] {
  // Scenes ('accordion-section-scenes') and Contract ('accordion-section-chords')
  // are platform sections pinned ahead of the plugin panels — exclude them so
  // assertions read as pure panel order.
  return Array.from(document.querySelectorAll('[data-testid^="accordion-section-"]'))
    .map((el) => el.getAttribute('data-testid') as string)
    .filter((id) => id !== 'accordion-section-scenes' && id !== 'accordion-section-chords');
}

describe('LoopWorkstation built-in panel order', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (useConnection as jest.Mock).mockReturnValue({
      isAllSystemsConnected: true,
      triggerConnectionFlash: jest.fn(),
      connectionStatus: { bridge: 'connected' },
      surgeStatus: { installed: true, loadable: true, checking: false, installing: false },
      apiKeyStatus: 'valid',
      installProgress: '',
      flashTrigger: 0,
    });
    (generateChordProgression as jest.Mock).mockReturnValue({
      key: { tonic: 'C', mode: 'major' },
      chords: ['C', 'F', 'G', 'C'],
    });
  });

  it('renders panels in the order reported by pluginManager.list()', async () => {
    // A customized order: chat first, then loops, then synth — the reverse of
    // their default relative positions. Only these three enabled keeps the
    // assertion small.
    const listMock = setupElectronAPI([
      makeBuiltinFixture('@signalsandsorcery/chat-panel', true, 0),
      makeBuiltinFixture('@signalsandsorcery/loops', true, 1),
      makeBuiltinFixture('@signalsandsorcery/synth-generator', true, 2),
      makeBuiltinFixture('@signalsandsorcery/drum-generator', false, 3),
      makeBuiltinFixture('@signalsandsorcery/instrument-generator', false, 4),
      makeBuiltinFixture('@signalsandsorcery/bass-generator', false, 5),
      makeBuiltinFixture('@signalsandsorcery/ensemble-generator', false, 6),
      makeBuiltinFixture('@signalsandsorcery/arp-generator', false, 7),
      makeBuiltinFixture('@signalsandsorcery/pad-generator', false, 8),
      makeBuiltinFixture('@signalsandsorcery/stems', false, 9),
      makeBuiltinFixture('@signalsandsorcery/recorder', false, 10),
      makeBuiltinFixture('@signalsandsorcery/animate', false, 11),
      makeBuiltinFixture('@signalsandsorcery/mix-assets', false, 12),
    ]);

    render(<LoopWorkstation />);

    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() => {
      expect(renderedPanelTestIds()).toEqual([
        'accordion-section-chat',
        'accordion-section-samples',
        'accordion-section-synths',
      ]);
    });
  });

  it('appends panels missing from the registry response after the reported ones, in default order', async () => {
    // Registry reports only chat (first). The other enabled-by-default panels
    // must still render, in their default relative order, after it.
    const listMock = setupElectronAPI([
      makeBuiltinFixture('@signalsandsorcery/chat-panel', true, 0),
    ]);

    render(<LoopWorkstation />);

    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() => {
      expect(renderedPanelTestIds()).toEqual([
        'accordion-section-chat',
        // Default order for the unreported rest; stems/recorder, animate and
        // mix-assets stay hidden because their default enabled state is false
        // (S-600: mix-assets' first-paint default now mirrors src/plugins/index.ts),
        // while loops (samples) ships enabled since 2026-09-20. (Chat's own
        // default is false too, but the registry reported it enabled here, and
        // a reported value always wins.)
        'accordion-section-drums',
        'accordion-section-instruments',
        'accordion-section-synths',
        'accordion-section-bass',
        'accordion-section-ensemble',
        'accordion-section-arp',
        'accordion-section-pads',
        'accordion-section-samples',
      ]);
    });
  });

  it('S-600: a remembered open Mix Assets panel is not lost while plugin:list is pending (first paint hides it)', async () => {
    localStorage.clear();
    localStorage.setItem('sas-accordion-state', JSON.stringify({ scenes: false, '@signalsandsorcery/mix-assets': true }));
    let answer: (v: PluginInfoFixture[]) => void = () => undefined;
    const listMock = setupElectronAPI([]);
    listMock.mockImplementation(() => new Promise<PluginInfoFixture[]>((resolve) => { answer = resolve; }));

    render(<LoopWorkstation />);
    await waitFor(() => expect(listMock).toHaveBeenCalled());
    // first paint: mix-assets ships off, so its panel is not mounted (no pluginHost:* call can reach a host-less
    // registration) and the remembered selection is kept as it was
    expect(renderedPanelTestIds()).not.toContain('accordion-section-mix-assets');
    const pluginHost = (window as unknown as { electronAPI: { pluginHost: { invoke: jest.Mock; subscribe: jest.Mock } } }).electronAPI.pluginHost;
    expect(pluginHost.invoke.mock.calls.filter((c) => c[0] === '@signalsandsorcery/mix-assets')).toEqual([]);
    expect(pluginHost.subscribe.mock.calls.filter((c) => c[0] === '@signalsandsorcery/mix-assets')).toEqual([]);
    expect(JSON.parse(localStorage.getItem('sas-accordion-state') ?? '{}')['@signalsandsorcery/mix-assets']).toBe(true);

    // the registry answers: the user had it enabled, so it mounts and opens where they left it
    answer([makeBuiltinFixture('@signalsandsorcery/mix-assets', true, 0)]);
    await waitFor(() => expect(renderedPanelTestIds()).toContain('accordion-section-mix-assets'));
    expect(document.querySelector('[data-testid="accordion-header-@signalsandsorcery/mix-assets"]')?.getAttribute('aria-expanded')).toBe('true');
  });
  it('ignores a persisted panel order slot for the removed Synth V built-in', async () => {
    const list = setupElectronAPI([
      makeBuiltinFixture('@signalsandsorcery/synthv-generator', true, 0),
      makeBuiltinFixture('@signalsandsorcery/chat-panel', true, 1),
    ]);
    render(<LoopWorkstation />);
    await waitFor(() => expect(list).toHaveBeenCalled());
    await waitFor(() => expect(renderedPanelTestIds()[0]).toBe('accordion-section-chat'));
    expect(renderedPanelTestIds()).not.toContain('accordion-section-synthv');
  });

});
