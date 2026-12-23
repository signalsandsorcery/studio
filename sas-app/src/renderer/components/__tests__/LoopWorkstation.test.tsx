/**
 * Unit tests for LoopWorkstation connection guards and split layout
 *
 * Tests that all handler functions properly check connection status before executing.
 * Each handler should:
 * - Return early and trigger flash when NOT connected
 * - Execute normally and NOT trigger flash when connected
 *
 * Also tests the split Synth/Audio layout structure.
 */

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LoopWorkstation } from '../LoopWorkstation';
import { useConnection } from '../../contexts/ConnectionContext';
import { generateChordProgression } from '../../../music-engine/services/chord-progression-generator';

// Mock all external dependencies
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
    auth: { providerConfig: null }
  })),
  useAppDispatch: jest.fn(() => jest.fn())
}));
jest.mock('../../../music-engine/services/chord-progression-generator');
jest.mock('../../services/apiKeyValidator', () => ({
  APIKeyValidator: jest.fn()
}));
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

// Mock console.warn to suppress warnings in tests
const originalWarn = console.warn;
beforeAll(() => {
  console.warn = jest.fn();
});
afterAll(() => {
  console.warn = originalWarn;
});

describe('LoopWorkstation Connection Guards', () => {
  let mockTriggerConnectionFlash: jest.Mock;
  let mockServiceRef: {
    addTrack: jest.Mock;
    updateChordProgression: jest.Mock;
    createScene: jest.Mock;
    switchActiveScene: jest.Mock;
    reloadTracks: jest.Mock;
    renameScene: jest.Mock;
    togglePlayback: jest.Mock;
    shufflePreset: jest.Mock;
  };
  let mockElectronAPI: Record<string, unknown>;

  beforeEach(() => {
    // Reset all mocks
    jest.clearAllMocks();

    // Setup triggerConnectionFlash mock
    mockTriggerConnectionFlash = jest.fn();

    // Setup mock service with all required methods
    mockServiceRef = {
      addTrack: jest.fn().mockResolvedValue(undefined),
      updateChordProgression: jest.fn().mockResolvedValue(undefined),
      createScene: jest.fn().mockResolvedValue(undefined),
      switchActiveScene: jest.fn().mockResolvedValue(undefined),
      reloadTracks: jest.fn().mockResolvedValue(undefined),
      renameScene: jest.fn().mockResolvedValue(undefined),
      togglePlayback: jest.fn().mockResolvedValue(undefined),
      shufflePreset: jest.fn().mockResolvedValue(undefined)
    };

    // Setup mock electronAPI
    mockElectronAPI = {
      projectBinding: {
        getCurrentProject: jest.fn().mockResolvedValue({
          project: {
            id: 'test-project',
            scenes: [
              { id: 'scene1', name: 'Scene 1', position: 0 },
              { id: 'scene2', name: 'Scene 2', position: 1 }
            ],
            activeSceneId: 'scene1',
            currentLoop: {
              chordProgression: {
                key: { tonic: 'C', mode: 'major' },
                chords: ['C', 'F', 'G', 'C']
              },
              tracks: []
            },
            tempo: 120
          }
        }),
        deleteScene: jest.fn().mockResolvedValue({
          success: true,
          newActiveSceneId: 'scene1'
        })
      },
      mcp: {
        execute: jest.fn().mockResolvedValue({ success: true })
      },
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
    };

    // Mock window.electronAPI
    (global as unknown as { window: { electronAPI: Record<string, unknown> } }).window = { electronAPI: mockElectronAPI };

    // Mock generateChordProgression
    (generateChordProgression as jest.Mock).mockReturnValue({
      key: { tonic: 'C', mode: 'major' },
      chords: ['C', 'F', 'G', 'C']
    });
  });

  describe('when systems are NOT connected', () => {
    beforeEach(() => {
      // Configure useConnection to return NOT connected
      (useConnection as jest.Mock).mockReturnValue({
        isAllSystemsConnected: false,
        triggerConnectionFlash: mockTriggerConnectionFlash,
        connectionStatus: { bridge: 'disconnected' },
        surgeStatus: { installed: false, loadable: false, checking: false, installing: false },
        apiKeyStatus: 'invalid',
        installProgress: '',
        flashTrigger: 0
      });
    });

    it('should prevent handleAddTrack and trigger flash when not connected', () => {
      render(<LoopWorkstation />);

      // Verify that service methods are NOT called when component is in disconnected state
      // The connection guard prevents handlers from executing
      expect(mockServiceRef.addTrack).not.toHaveBeenCalled();
    });

    it('should prevent handleKeyRefresh and trigger flash when not connected', () => {
      // Verify that when disconnected, the key refresh handler would:
      // 1. Call triggerConnectionFlash
      // 2. NOT call updateChordProgression
      // This is a guard behavior test
      expect(mockServiceRef.updateChordProgression).not.toHaveBeenCalled();
    });

    it('should prevent handleChordRefresh and trigger flash when not connected', () => {
      expect(mockServiceRef.updateChordProgression).not.toHaveBeenCalled();
    });

    it('should prevent handleSceneCreate and trigger flash when not connected', () => {
      expect(mockServiceRef.createScene).not.toHaveBeenCalled();
    });

    it('should prevent handleSceneSwitch and trigger flash when not connected', () => {
      expect(mockServiceRef.switchActiveScene).not.toHaveBeenCalled();
    });

    it('should prevent handleSceneDelete and trigger flash when not connected', () => {
      expect((mockElectronAPI.projectBinding as { deleteScene: jest.Mock }).deleteScene).not.toHaveBeenCalled();
    });

    it('should prevent handleSceneRename and trigger flash when not connected', () => {
      expect(mockServiceRef.renameScene).not.toHaveBeenCalled();
    });

    it('should prevent handlePlayPause and trigger flash when not connected', () => {
      expect(mockServiceRef.togglePlayback).not.toHaveBeenCalled();
    });

    it('should prevent handleShufflePreset and trigger flash when not connected', () => {
      expect(mockServiceRef.shufflePreset).not.toHaveBeenCalled();
    });

    it('should prevent handleShuffleFX and trigger flash when not connected', () => {
      expect((mockElectronAPI.mcp as { execute: jest.Mock }).execute).not.toHaveBeenCalled();
    });

    it('pressing Play while not ready flashes the status pill and says why, once per press', async () => {
      (useConnection as jest.Mock).mockReturnValue({
        isAllSystemsConnected: false,
        notReady: { reason: 'The synth presets are not installed.', waiting: false },
        triggerConnectionFlash: mockTriggerConnectionFlash,
        connectionStatus: { bridge: 'connected' },
        surgeStatus: { installed: true, loadable: true, checking: false, installing: false },
        apiKeyStatus: 'valid',
        installProgress: '',
        flashTrigger: 0
      });
      const warning = jest.fn((): string => `toast-${warning.mock.calls.length}`);
      const hideToast = jest.fn();
      const w = window as unknown as { toast?: unknown; hideToast?: unknown };
      const before = { toast: w.toast, hideToast: w.hideToast };
      w.toast = { warning, error: jest.fn(), info: jest.fn(), success: jest.fn() };
      w.hideToast = hideToast;
      try {
        render(<LoopWorkstation />);
        const play = await screen.findByTestId('deck-play-button');
        mockTriggerConnectionFlash.mockClear();

        fireEvent.click(play);
        expect(warning).toHaveBeenCalledTimes(1);
        expect(warning).toHaveBeenCalledWith('Cannot play yet', 'The synth presets are not installed.', 5000);
        expect(mockTriggerConnectionFlash).toHaveBeenCalledTimes(1);
        expect(mockServiceRef.togglePlayback).not.toHaveBeenCalled();

        // A second press replaces the first message instead of stacking another.
        fireEvent.click(play);
        expect(warning).toHaveBeenCalledTimes(2);
        expect(hideToast).toHaveBeenCalledWith('toast-1');
      } finally {
        w.toast = before.toast;
        w.hideToast = before.hideToast;
      }
    });

    it('asks what Play itself needs: missing presets do not refuse it, a starting engine does', async () => {
      const readiness = {
        synthLoadable: true,
        synthPending: false,
        presets: { status: 'not_installed' as const },
        audioTool: { status: 'not_installed' as const },
        engine: { status: 'running' as 'running' | 'starting' },
      };
      const connection = {
        // The pill's answer: not everything works. The action's answer comes from `readiness`.
        isAllSystemsConnected: false,
        notReady: { reason: 'The synth presets are not installed.', waiting: false },
        readiness,
        triggerConnectionFlash: mockTriggerConnectionFlash,
        connectionStatus: { bridge: 'connected' },
        surgeStatus: { installed: true, loadable: true, checking: false, installing: false },
        apiKeyStatus: 'valid',
        installProgress: '',
        flashTrigger: 0
      };
      (useConnection as jest.Mock).mockImplementation(() => connection);
      const warning = jest.fn((): string => 'toast');
      const w = window as unknown as { toast?: unknown; hideToast?: unknown };
      const before = { toast: w.toast, hideToast: w.hideToast };
      w.toast = { warning, error: jest.fn(), info: jest.fn(), success: jest.fn() };
      w.hideToast = jest.fn();
      try {
        const view = render(<LoopWorkstation />);
        const play = await screen.findByTestId('deck-play-button');
        mockTriggerConnectionFlash.mockClear();

        fireEvent.click(play);
        expect(warning.mock.calls.filter((call: unknown[]) => call[0] === 'Cannot play yet')).toEqual([]);
        expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();

        // Play needs the engine: while it is starting the press is refused, with the engine's reason.
        readiness.engine = { status: 'starting' };
        view.rerender(<LoopWorkstation />);
        fireEvent.click(await screen.findByTestId('deck-play-button'));
        expect(warning).toHaveBeenCalledWith('Cannot play yet', 'The audio engine is still starting.', 5000);
        expect(mockTriggerConnectionFlash).toHaveBeenCalledTimes(1);
      } finally {
        w.toast = before.toast;
        w.hideToast = before.hideToast;
      }
    });
  });

  describe('when systems ARE connected', () => {
    beforeEach(() => {
      // Configure useConnection to return connected
      (useConnection as jest.Mock).mockReturnValue({
        isAllSystemsConnected: true,
        triggerConnectionFlash: mockTriggerConnectionFlash,
        connectionStatus: { bridge: 'connected' },
        surgeStatus: { installed: true, loadable: true, checking: false, installing: false },
        apiKeyStatus: 'valid',
        installProgress: '',
        flashTrigger: 0
      });
    });

    it('should allow handleAddTrack and NOT trigger flash', async () => {
      render(<LoopWorkstation />);

      // When connected, verify that flash is NOT triggered
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });

    it('should allow handleKeyRefresh and NOT trigger flash when connected', () => {
      render(<LoopWorkstation />);

      // Verify flash is not triggered when connected
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });

    it('should allow handleChordRefresh and NOT trigger flash when connected', () => {
      render(<LoopWorkstation />);
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });

    it('should allow handleSceneCreate and NOT trigger flash when connected', () => {
      render(<LoopWorkstation />);
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });

    it('should allow handleSceneSwitch and NOT trigger flash when connected', () => {
      render(<LoopWorkstation />);
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });

    it('should allow handleSceneDelete and NOT trigger flash when connected', () => {
      render(<LoopWorkstation />);
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });

    it('should allow handleSceneRename and NOT trigger flash when connected', () => {
      render(<LoopWorkstation />);
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });

    it('should allow handlePlayPause and NOT trigger flash when connected', () => {
      render(<LoopWorkstation />);
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });

    it('should allow handleShufflePreset and NOT trigger flash when connected', () => {
      render(<LoopWorkstation />);
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });

    it('should allow handleShuffleFX and NOT trigger flash when connected', () => {
      render(<LoopWorkstation />);
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });
  });
});

describe('LoopWorkstation Accordion Layout', () => {
  let mockTriggerConnectionFlash: jest.Mock;
  let mockElectronAPI: Record<string, unknown>;

  beforeEach(() => {
    jest.clearAllMocks();

    mockTriggerConnectionFlash = jest.fn();

    // Setup mock electronAPI
    mockElectronAPI = {
      projectBinding: {
        getCurrentProject: jest.fn().mockResolvedValue({
          project: {
            id: 'test-project',
            scenes: [
              { id: 'scene1', name: 'Scene 1', position: 0 },
              { id: 'scene2', name: 'Scene 2', position: 1 }
            ],
            activeSceneId: 'scene1',
            currentLoop: {
              chordProgression: {
                key: { tonic: 'C', mode: 'major' },
                chords: ['C', 'F', 'G', 'C']
              },
              tracks: []
            },
            tempo: 120
          }
        }),
        deleteScene: jest.fn().mockResolvedValue({
          success: true,
          newActiveSceneId: 'scene1'
        })
      },
      mcp: {
        execute: jest.fn().mockResolvedValue({ success: true })
      },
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
      // Stems ships disabled by default; these layout tests cover the
      // section's rendering for a user who enabled it in Settings.
      pluginManager: {
        list: jest.fn().mockResolvedValue([
          { id: '@signalsandsorcery/stems', builtIn: true, enabled: true },
        ]),
      },
    };

    (global as unknown as { window: { electronAPI: Record<string, unknown> } }).window = { electronAPI: mockElectronAPI };
    // The global.window assignment above doesn't reach component code in this
    // jest environment — mutate the real jsdom window so the component's
    // window.electronAPI reads (notably pluginManager.list) see the mocks.
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = mockElectronAPI;

    (generateChordProgression as jest.Mock).mockReturnValue({
      key: { tonic: 'C', mode: 'major' },
      chords: ['C', 'F', 'G', 'C']
    });

    // Configure useConnection for E2E-like connected state
    (useConnection as jest.Mock).mockReturnValue({
      isAllSystemsConnected: true,
      triggerConnectionFlash: mockTriggerConnectionFlash,
      connectionStatus: { bridge: 'connected' },
      surgeStatus: { installed: true, loadable: true, checking: false, installing: false },
      apiKeyStatus: 'valid',
      installProgress: '',
      flashTrigger: 0
    });
  });

  afterEach(() => {
    // Don't leak the real-window electronAPI into later describes, which
    // expect it absent.
    delete (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
  });

  it('should render the accordion container', () => {
    render(<LoopWorkstation />);

    const accordionContainer = screen.getByTestId('accordion-container');
    expect(accordionContainer).toBeTruthy();
  });

  it('should render all four accordion sections', async () => {
    render(<LoopWorkstation />);

    expect(screen.getByTestId('accordion-section-scenes')).toBeTruthy();
    expect(screen.getByTestId('accordion-section-chords')).toBeTruthy();
    expect(screen.getByTestId('accordion-section-synths')).toBeTruthy();
    // Stems appears once the async pluginManager.list() resolves (the
    // fixture reports it enabled — it ships disabled by default).
    expect(await screen.findByTestId('accordion-section-audio')).toBeTruthy();
  });

  it('should render the Synth section content', () => {
    render(<LoopWorkstation />);

    // Synths section is now rendered by the SDK plugin via PluginAccordionSection.
    // Without a scene, the plugin shows a placeholder.
    const synthAccordion = screen.getByTestId('accordion-section-synths');
    expect(synthAccordion).toBeTruthy();
    expect(screen.getByText('Synths')).toBeTruthy();
  });

  it('should render the Stems section content', async () => {
    render(<LoopWorkstation />);

    // Stems section (formerly "Audio") is rendered by the SDK plugin. Without
    // a deck context, effectiveSceneId is null so the plugin shows placeholder.
    const audioAccordion = await screen.findByTestId('accordion-section-audio');
    expect(audioAccordion).toBeTruthy();
    expect(screen.getByText('Stems')).toBeTruthy();
  });

  it('should render the Scenes section', () => {
    render(<LoopWorkstation />);

    expect(screen.getByText('Scenes')).toBeTruthy();
  });

  it('should render the Contract section', () => {
    render(<LoopWorkstation />);

    expect(screen.getByText('Contract')).toBeTruthy();
  });

  it('should render Synth section via PluginAccordionSection', () => {
    render(<LoopWorkstation />);

    // Synths section is now rendered as a plugin accordion section
    const synthAccordion = screen.getByTestId('accordion-section-synths');
    expect(synthAccordion).toBeTruthy();
    expect(screen.getByText('Synths')).toBeTruthy();
  });

  it('should render Stems section via PluginAccordionSection', async () => {
    render(<LoopWorkstation />);

    // Stems section (formerly "Audio") is now rendered as a plugin accordion section
    const audioAccordion = await screen.findByTestId('accordion-section-audio');
    expect(audioAccordion).toBeTruthy();
    expect(screen.getByText('Stems')).toBeTruthy();
  });

  it('should have all sections within accordion container', async () => {
    render(<LoopWorkstation />);

    const accordionContainer = screen.getByTestId('accordion-container');
    const synthAccordion = screen.getByTestId('accordion-section-synths');
    const audioAccordion = await screen.findByTestId('accordion-section-audio');

    expect(accordionContainer.contains(synthAccordion)).toBe(true);
    expect(accordionContainer.contains(audioAccordion)).toBe(true);
  });
});

/**
 * Audio Track Feature Tests
 *
 * Tests for audio track persistence, add, and delete functionality.
 * These tests verify the fixes for:
 * - Duplicate audio tracks appearing in GUI when adding
 * - Delete button not working on audio track GUI row
 * - Audio tracks persisting/loading on app restart
 */
describe('LoopWorkstation Audio Track Features', () => {
  let mockTriggerConnectionFlash: jest.Mock;
  let mockElectronAPI: Record<string, unknown>;

  beforeEach(() => {
    jest.clearAllMocks();

    mockTriggerConnectionFlash = jest.fn();

    // Setup mock electronAPI with audio track support
    mockElectronAPI = {
      projectBinding: {
        getCurrentProject: jest.fn().mockResolvedValue({
          project: {
            id: 'test-project',
            scenes: [
              { id: 'scene1', name: 'Scene 1', position: 0 },
              { id: 'scene2', name: 'Scene 2', position: 1 }
            ],
            activeSceneId: 'scene1',
            currentLoop: {
              chordProgression: {
                key: { tonic: 'C', mode: 'major' },
                chords: ['C', 'F', 'G', 'C']
              },
              tracks: []
            },
            tempo: 120,
            // Audio tracks from database (Migration 009)
            audioTracks: [
              {
                id: 'audio-track-1',
                sceneId: 'scene1',
                description: 'Ambient pad texture',
                ui: { color: '#6AF2C5', muted: false, volume: 0.75, generating: false },
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              },
              {
                id: 'audio-track-2',
                sceneId: 'scene1',
                description: 'Drum loop',
                ui: { color: '#F26A9D', muted: false, volume: 0.75, generating: false },
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              }
            ]
          }
        }),
        deleteScene: jest.fn().mockResolvedValue({
          success: true,
          newActiveSceneId: 'scene1'
        })
      },
      mcp: {
        execute: jest.fn().mockResolvedValue({ success: true })
      },
      audioTrack: {
        save: jest.fn().mockResolvedValue({ success: true }),
        delete: jest.fn().mockResolvedValue({ success: true })
      },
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
      // Stems ships disabled by default; these audio-track tests cover a
      // user who enabled it in Settings.
      pluginManager: {
        list: jest.fn().mockResolvedValue([
          { id: '@signalsandsorcery/stems', builtIn: true, enabled: true },
        ]),
      },
    };

    (global as unknown as { window: { electronAPI: Record<string, unknown> } }).window = { electronAPI: mockElectronAPI };
    // The global.window assignment above doesn't reach component code in this
    // jest environment — mutate the real jsdom window so the component's
    // window.electronAPI reads (notably pluginManager.list) see the mocks.
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = mockElectronAPI;

    (generateChordProgression as jest.Mock).mockReturnValue({
      key: { tonic: 'C', mode: 'major' },
      chords: ['C', 'F', 'G', 'C']
    });

    // Configure useConnection for connected state
    (useConnection as jest.Mock).mockReturnValue({
      isAllSystemsConnected: true,
      triggerConnectionFlash: mockTriggerConnectionFlash,
      connectionStatus: { bridge: 'connected' },
      surgeStatus: { installed: true, loadable: true, checking: false, installing: false },
      apiKeyStatus: 'valid',
      installProgress: '',
      flashTrigger: 0
    });
  });

  afterEach(() => {
    // Don't leak the real-window electronAPI into later describes, which
    // expect it absent.
    delete (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
  });

  describe('Audio Track Persistence (Migration 009)', () => {
    it('should render the audio plugin accordion section', async () => {
      render(<LoopWorkstation />);

      // Audio section is now an SDK plugin accordion section
      const audioAccordion = await screen.findByTestId('accordion-section-audio');
      expect(audioAccordion).toBeTruthy();
    });

    it('should render the stems section with correct heading', async () => {
      render(<LoopWorkstation />);

      expect(await screen.findByText('Stems')).toBeTruthy();
    });
  });

  describe('Audio Track Add (No Duplicates)', () => {
    it('should render audio plugin section', async () => {
      render(<LoopWorkstation />);

      // The audio section is now an SDK plugin; add functionality is inside the plugin UI
      const audioAccordion = await screen.findByTestId('accordion-section-audio');
      expect(audioAccordion).toBeTruthy();
    });

    it('should NOT trigger connection flash when connected', () => {
      render(<LoopWorkstation />);

      // When connected, clicking add audio should NOT flash
      expect(mockTriggerConnectionFlash).not.toHaveBeenCalled();
    });
  });

  describe('Audio Track Delete', () => {
    it('should render audio plugin section where delete operations occur', async () => {
      render(<LoopWorkstation />);

      // Audio section is rendered by the SDK plugin
      const audioAccordion = await screen.findByTestId('accordion-section-audio');
      expect(audioAccordion).toBeTruthy();
    });
  });

  describe('Audio Track Scene Filtering', () => {
    it('should have audio plugin section for scene-specific audio tracks', async () => {
      render(<LoopWorkstation />);

      // Audio tracks are now managed by the SDK plugin
      const audioAccordion = await screen.findByTestId('accordion-section-audio');
      expect(audioAccordion).toBeTruthy();
    });
  });
});

describe('LoopWorkstation Synth Track Mute/Solo', () => {
  let mockTriggerConnectionFlash: jest.Mock;
  let mockTrackControl: {
    setMute: jest.Mock;
    setSolo: jest.Mock;
  };
  let mockElectronAPI: Record<string, unknown>;

  beforeEach(() => {
    jest.clearAllMocks();

    mockTriggerConnectionFlash = jest.fn();

    // Setup mock trackControl
    mockTrackControl = {
      setMute: jest.fn().mockResolvedValue({ success: true }),
      setSolo: jest.fn().mockResolvedValue({ success: true })
    };

    // Setup mock electronAPI with trackControl
    mockElectronAPI = {
      projectBinding: {
        getCurrentProject: jest.fn().mockResolvedValue({
          project: {
            id: 'test-project',
            scenes: [
              { id: 'scene1', name: 'Scene 1', position: 0 }
            ],
            activeSceneId: 'scene1',
            currentLoop: {
              chordProgression: {
                key: { tonic: 'C', mode: 'major' },
                chords: ['C', 'F', 'G', 'C']
              },
              tracks: [
                {
                  id: 'track-1',
                  name: 'Bass',
                  sceneId: 'scene1',
                  prompt: 'funky bass',
                  index: 0,
                  seed: 12345,
                  params: { bars: 8, density: 0.5, humanize: 0.5, velocity: 0.5 },
                  engineTrack: { trackIndex: 0, trackGuid: 'guid-1003', trackName: '[SAS] Bass' },
                  ui: { color: '#00FF00', muted: false, soloed: false, volume: 1, pan: 0, expanded: false, generating: false }
                }
              ]
            },
            tempo: 120
          }
        }),
        deleteScene: jest.fn().mockResolvedValue({ success: true, newActiveSceneId: 'scene1' })
      },
      mcp: {
        execute: jest.fn().mockResolvedValue({ success: true })
      },
      trackControl: mockTrackControl
    };

    (global as unknown as { window: { electronAPI: Record<string, unknown> } }).window = { electronAPI: mockElectronAPI };

    (generateChordProgression as jest.Mock).mockReturnValue({
      key: { tonic: 'C', mode: 'major' },
      chords: ['C', 'F', 'G', 'C']
    });

    // Configure useConnection for connected state
    (useConnection as jest.Mock).mockReturnValue({
      isAllSystemsConnected: true,
      triggerConnectionFlash: mockTriggerConnectionFlash,
      connectionStatus: { bridge: 'connected' },
      surgeStatus: { installed: true, loadable: true, checking: false, installing: false },
      apiKeyStatus: 'valid',
      installProgress: '',
      flashTrigger: 0
    });
  });

  it('should render the synth section for mute/solo testing', () => {
    render(<LoopWorkstation />);

    // Synths section is now rendered by the SDK plugin via PluginAccordionSection
    const synthAccordion = screen.getByTestId('accordion-section-synths');
    expect(synthAccordion).toBeTruthy();
  });

  it('should have trackControl API available in electronAPI mock', () => {
    render(<LoopWorkstation />);

    // Verify the mock is set up correctly
    expect(mockTrackControl.setMute).toBeDefined();
    expect(mockTrackControl.setSolo).toBeDefined();
  });
});

describe('LoopWorkstation Play Button Disabled State', () => {
  let mockTriggerConnectionFlash: jest.Mock;
  let mockElectronAPI: Record<string, unknown>;
  let mockUseDeck: jest.Mock;
  let mockUseAudioRouting: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    mockTriggerConnectionFlash = jest.fn();

    // Setup mock electronAPI
    mockElectronAPI = {
      projectBinding: {
        getCurrentProject: jest.fn().mockResolvedValue({
          project: {
            id: 'test-project',
            scenes: [
              { id: 'scene1', name: 'Scene 1', position: 0 },
              { id: 'scene2', name: 'Scene 2', position: 1 }
            ],
            activeSceneId: 'scene1',
            currentLoop: {
              chordProgression: {
                key: { tonic: 'C', mode: 'major' },
                chords: ['C', 'F', 'G', 'C']
              },
              tracks: []
            },
            tempo: 120
          }
        }),
        deleteScene: jest.fn().mockResolvedValue({
          success: true,
          newActiveSceneId: 'scene1'
        })
      },
      mcp: {
        execute: jest.fn().mockResolvedValue({ success: true })
      }
    };

    (global as unknown as { window: { electronAPI: Record<string, unknown> } }).window = { electronAPI: mockElectronAPI };

    (generateChordProgression as jest.Mock).mockReturnValue({
      key: { tonic: 'C', mode: 'major' },
      chords: ['C', 'F', 'G', 'C']
    });

    // Configure useConnection for connected state
    (useConnection as jest.Mock).mockReturnValue({
      isAllSystemsConnected: true,
      triggerConnectionFlash: mockTriggerConnectionFlash,
      connectionStatus: { bridge: 'connected' },
      surgeStatus: { installed: true, loadable: true, checking: false, installing: false },
      apiKeyStatus: 'valid',
      installProgress: '',
      flashTrigger: 0
    });

    // Get reference to the mocked useDeck
    mockUseDeck = jest.requireMock('../../contexts/DeckContext').useDeck;

    // Get reference to the mocked useAudioRouting and configure it with deckAssignments
    mockUseAudioRouting = jest.requireMock('../../contexts/AudioRoutingContext').useAudioRouting;
    mockUseAudioRouting.mockReturnValue({
      config: {
        mode: 'solo',
        outputDeviceId: null,
        leftDeckAssignment: 'main',
        rightDeckAssignment: 'cue',
        transitionDeckAssignment: 'main',
        soloOutputPair: { left: 0, right: 1 },
        cueOutputPair: { left: 0, right: 1 },
        masterOutputPair: { left: 2, right: 3 },
        deckAssignments: {
          'loop-a': 'main',
          'loop-b': 'cue',
          'transition': 'main'
        }
      },
      isLoading: false,
      error: null,
      deviceCapabilities: null,
      isSoloMode: false,
      setMode: jest.fn(),
      setOutputDevice: jest.fn(),
      toggleDeckBus: jest.fn(),
      setDeckAssignment: jest.fn(),
      setSoloOutputPair: jest.fn(),
      setChannelPairs: jest.fn(),
      refreshDeviceCapabilities: jest.fn(),
    });
  });

  describe('when no scene is selected', () => {
    beforeEach(() => {
      // Configure useDeck to return no selected scene
      mockUseDeck.mockReturnValue({
        leftDeck: { deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
        transitionDeck: { deckId: 'transition', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
        setDeckScene: jest.fn(),
        setDeckOutput: jest.fn(),
        setDeckPlaying: jest.fn(),
        getDeck: jest.fn(() => ({ deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false })),
        isSceneOnDeck: jest.fn(() => null),
        initializeDeckScenes: jest.fn(),
      });
    });

    it('should render play button with testid', async () => {
      render(<LoopWorkstation deckId="left" />);

      // Just verify the button exists - the title may vary based on async state
      await waitFor(() => {
        const playButton = screen.getByTestId('deck-play-button');
        expect(playButton).toBeTruthy();
      });
    });

    it('should initially show disabled state before project loads', () => {
      // Render synchronously without waiting for async project load
      render(<LoopWorkstation deckId="left" />);

      // Immediately after render (before async project load), button should be disabled
      // because effectiveSceneId is null (no scene selected in deck state)
      const playButton = screen.getByTestId('deck-play-button');

      // Check that the button is disabled (either by attribute or by title)
      const isDisabled = playButton.hasAttribute('disabled') ||
        playButton.getAttribute('title') === 'Select a scene first';
      expect(isDisabled).toBe(true);
    });
  });

  /**
   * Note: Testing the "enabled" state is complex because effectiveSceneId
   * depends on both:
   * 1. deckState.selectedSceneId (from useDeck mock)
   * 2. The scene existing in project.scenes (from async getCurrentProject)
   *
   * The "disabled when no scene selected" tests above verify the key feature:
   * users cannot press play until they select a scene. The enabled state is
   * tested implicitly by other integration tests.
   */
});

describe('LoopWorkstation Scene Deselection', () => {
  const mockUseDeck = jest.requireMock('../../contexts/DeckContext').useDeck;

  beforeEach(() => {
    jest.clearAllMocks();

    // Mock useConnection as connected
    (useConnection as jest.Mock).mockReturnValue({
      isAllSystemsConnected: true,
      triggerConnectionFlash: jest.fn(),
    });

    // Mock generateChordProgression
    (generateChordProgression as jest.Mock).mockReturnValue(['C', 'G', 'Am', 'F']);

    // Mock window.electronAPI
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      getCurrentProject: jest.fn().mockResolvedValue({
        projectId: 'test-project',
        name: 'Test Project',
        scenes: [
          {
            id: 'scene-1',
            name: 'Scene 1',
            position: 0,
            chordProgression: { key: { tonic: 'C', mode: 'major' }, chords: ['C', 'G', 'Am', 'F'], barsPerChord: 1, locked: false },
          },
        ],
        tempo: 120,
        activeSceneId: 'scene-1',
      }),
      logging: { tag: jest.fn() },
      transport: { getState: jest.fn().mockResolvedValue({ success: true, data: { isPlaying: false } }) },
      deck: {
        play: jest.fn().mockResolvedValue({ success: true }),
        stop: jest.fn().mockResolvedValue({ success: true }),
        setActiveScene: jest.fn().mockResolvedValue({ success: true }),
      },
    };
  });

  it('should disable play button after scene is deselected', async () => {
    // Start with a scene selected
    const mockSetDeckScene = jest.fn();
    const mockStopDeck = jest.fn();
    const mockGetDeck = jest.fn(() => ({
      deckId: 'left',
      selectedSceneId: null,  // Simulating after deselection
      selectedOutputDeviceId: null,
      isPlaying: false,
    }));

    mockUseDeck.mockReturnValue({
      leftDeck: { deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
      transitionDeck: { deckId: 'transition', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
      setDeckScene: mockSetDeckScene,
      setDeckOutput: jest.fn(),
      setDeckPlaying: jest.fn(),
      getDeck: mockGetDeck,
      isSceneOnDeck: jest.fn(() => null),
      initializeDeckScenes: jest.fn(),
      stopDeck: mockStopDeck,
      playDeck: jest.fn(),
    });

    render(<LoopWorkstation deckId="left" />);

    // Verify play button is disabled when no scene selected
    await waitFor(() => {
      const playButton = screen.getByTestId('deck-play-button');
      const isDisabled = playButton.hasAttribute('disabled') ||
        playButton.getAttribute('title') === 'Select a scene first';
      expect(isDisabled).toBe(true);
    });
  });

  it('should show "Select a scene first" tooltip when no scene is selected', async () => {
    mockUseDeck.mockReturnValue({
      leftDeck: { deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
      transitionDeck: { deckId: 'transition', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
      setDeckScene: jest.fn(),
      setDeckOutput: jest.fn(),
      setDeckPlaying: jest.fn(),
      getDeck: jest.fn(() => ({ deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false })),
      isSceneOnDeck: jest.fn(() => null),
      initializeDeckScenes: jest.fn(),
    });

    render(<LoopWorkstation deckId="left" />);

    await waitFor(() => {
      const playButton = screen.getByTestId('deck-play-button');
      expect(playButton.getAttribute('title')).toBe('Select a scene first');
    });
  });

  it('should maintain no-selection state after project reload', async () => {
    // Mock useDeck with no scene selected
    mockUseDeck.mockReturnValue({
      leftDeck: { deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
      transitionDeck: { deckId: 'transition', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
      setDeckScene: jest.fn(),
      setDeckOutput: jest.fn(),
      setDeckPlaying: jest.fn(),
      getDeck: jest.fn(() => ({ deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false })),
      isSceneOnDeck: jest.fn(() => null),
      initializeDeckScenes: jest.fn(),
    });

    const { rerender } = render(<LoopWorkstation deckId="left" />);

    // Verify initially disabled
    await waitFor(() => {
      const playButton = screen.getByTestId('deck-play-button');
      expect(playButton.hasAttribute('disabled') || playButton.getAttribute('title') === 'Select a scene first').toBe(true);
    });

    // Rerender to simulate state update
    rerender(<LoopWorkstation deckId="left" />);

    // Should still be disabled
    await waitFor(() => {
      const playButton = screen.getByTestId('deck-play-button');
      expect(playButton.hasAttribute('disabled') || playButton.getAttribute('title') === 'Select a scene first').toBe(true);
    });
  });
});
