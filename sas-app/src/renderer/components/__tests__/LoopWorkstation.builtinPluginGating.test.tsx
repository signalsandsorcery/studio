/**
 * Tests that LoopWorkstation hides built-in plugin accordion sections when the
 * registry reports them as disabled, and shows them when enabled.
 *
 * Background: built-in plugin sections (synth-generator, loops,
 * chat-panel) are rendered as hardcoded JSX. They must observe
 * the `enabled` flag returned by `window.electronAPI.pluginManager.list()` so
 * the user's toggle in Settings → Plugins actually hides/shows the section
 * after restart.
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { LoopWorkstation } from '../LoopWorkstation';
import { useConnection } from '../../contexts/ConnectionContext';
import { generateChordProgression } from '../../../music-engine/services/chord-progression-generator';

// The app mounts BindingProvider above the workstation. Keep this isolated
// component fixture independent of the main process binding poll.
jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => ({ boundProject: null }),
}));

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

function makeBuiltinFixture(id: string, enabled: boolean): PluginInfoFixture {
  return {
    id,
    displayName: id,
    version: '1.0.0',
    description: '',
    generatorType: 'midi',
    status: enabled ? 'active' : 'disabled',
    enabled,
    sortOrder: 0,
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

describe('LoopWorkstation built-in plugin gating', () => {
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

  it('hides the chat accordion when the registry reports it disabled', async () => {
    const listMock = setupElectronAPI([
      makeBuiltinFixture('@signalsandsorcery/synth-generator', true),
      makeBuiltinFixture('@signalsandsorcery/loops', true),
      makeBuiltinFixture('@signalsandsorcery/chat-panel', false),
    ]);

    render(<LoopWorkstation />);

    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() => {
      expect(screen.queryByTestId('accordion-section-chat')).toBeNull();
    });
  });

  it('shows the chat accordion when the registry reports it enabled', async () => {
    const listMock = setupElectronAPI([
      makeBuiltinFixture('@signalsandsorcery/synth-generator', true),
      makeBuiltinFixture('@signalsandsorcery/loops', true),
      makeBuiltinFixture('@signalsandsorcery/chat-panel', true),
    ]);

    render(<LoopWorkstation />);

    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() => {
      expect(screen.queryByTestId('accordion-section-chat')).not.toBeNull();
    });
  });

  it('hides each disabled built-in section independently', async () => {
    const listMock = setupElectronAPI([
      makeBuiltinFixture('@signalsandsorcery/synth-generator', false),
      makeBuiltinFixture('@signalsandsorcery/loops', true),
      makeBuiltinFixture('@signalsandsorcery/chat-panel', false),
    ]);

    render(<LoopWorkstation />);

    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() => {
      expect(screen.queryByTestId('accordion-section-synths')).toBeNull();
      expect(screen.queryByTestId('accordion-section-chat')).toBeNull();
      expect(screen.queryByTestId('accordion-section-samples')).not.toBeNull();
    });
  });

  it('uses safe defaults when pluginManager.list() rejects', async () => {
    const listMock = jest.fn().mockRejectedValue(new Error('IPC unavailable'));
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

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    render(<LoopWorkstation />);

    await waitFor(() => expect(listMock).toHaveBeenCalled());
    // Defaults must match src/plugins/index.ts: synth and loops (samples)
    // ship enabled (loops since 2026-09-20 — the Splice/loop import surface);
    // chat ships disabled by default.
    await waitFor(() => {
      expect(screen.queryByTestId('accordion-section-synths')).not.toBeNull();
      expect(screen.queryByTestId('accordion-section-samples')).not.toBeNull();
      expect(screen.queryByTestId('accordion-section-chat')).toBeNull();
    });
    errorSpy.mockRestore();
  });
});
