/**
 * Tests for setup-handlers.ts
 *
 * Tests cover the IPC handlers registered by registerSetupHandlers(),
 * particularly the synth-track, audio-track, and transition loading handlers.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Mock } from 'jest-mock';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMock = Mock<(...args: any[]) => any>;

// Type definitions for mocks
interface MockEngine {
  getTrackList: AnyMock;
  setTrackMute: AnyMock;
  setTrackSolo: AnyMock;
  clearAllSolos: AnyMock;
  setTrackVolume: AnyMock;
  setTrackPan: AnyMock;
  createTrack: AnyMock;
  deleteTrack: AnyMock;
  deleteAllTracks: AnyMock;
  deleteAllScenes: AnyMock;
  deckAddTrack: AnyMock;
  deckList: AnyMock;
  loadPlugin: AnyMock;
  setPluginState: AnyMock;
  createMidiClip: AnyMock;
  projectSave: AnyMock;
  projectLoad: AnyMock;
  transportGetState: AnyMock;
  transportPrepare: AnyMock;
  transportIsGraphReady: AnyMock;
  addAudioClip: AnyMock;
  isConnected: AnyMock;
  getOrCreateScene: AnyMock;
  // Bus architecture methods
  getSceneList: AnyMock;
  addTrackToScene: AnyMock;
  createScene: AnyMock;
  assignSceneToDeck: AnyMock;
  midiPanic: AnyMock;
  renameScene: AnyMock;
  activateScene: AnyMock;
  performanceDeckClearQueue: AnyMock;
}

// Create mock engine
const createMockEngine = (): MockEngine => ({
  getTrackList: jest.fn() as AnyMock,
  setTrackMute: jest.fn() as AnyMock,
  setTrackSolo: jest.fn() as AnyMock,
  clearAllSolos: jest.fn() as AnyMock,
  setTrackVolume: jest.fn() as AnyMock,
  setTrackPan: jest.fn() as AnyMock,
  createTrack: jest.fn() as AnyMock,
  deleteTrack: jest.fn() as AnyMock,
  deleteAllTracks: jest.fn() as AnyMock,
  deleteAllScenes: jest.fn() as AnyMock,
  deckAddTrack: jest.fn() as AnyMock,
  deckList: jest.fn() as AnyMock,
  loadPlugin: jest.fn() as AnyMock,
  setPluginState: jest.fn() as AnyMock,
  createMidiClip: jest.fn() as AnyMock,
  projectSave: jest.fn() as AnyMock,
  projectLoad: jest.fn() as AnyMock,
  transportGetState: jest.fn() as AnyMock,
  transportPrepare: jest.fn() as AnyMock,
  transportIsGraphReady: jest.fn() as AnyMock,
  addAudioClip: jest.fn() as AnyMock,
  isConnected: jest.fn() as AnyMock,
  getOrCreateScene: jest.fn() as AnyMock,
  // Bus architecture methods
  getSceneList: jest.fn() as AnyMock,
  addTrackToScene: jest.fn() as AnyMock,
  createScene: jest.fn() as AnyMock,
  assignSceneToDeck: jest.fn() as AnyMock,
  midiPanic: jest.fn() as AnyMock,
  renameScene: jest.fn() as AnyMock,
  activateScene: jest.fn() as AnyMock,
  performanceDeckClearQueue: (jest.fn() as AnyMock).mockResolvedValue({ ok: true }),
});

let mockEngine: MockEngine;

// Mock project binding service
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockProjectBindingService: Record<string, Mock<(...args: any[]) => any>> = {
  getCurrentProject: jest.fn() as AnyMock,
  getProjectScenes: jest.fn() as AnyMock,
  getSceneTracks: jest.fn() as AnyMock,
  getSceneMusicalContext: jest.fn() as AnyMock,
  getTrackMidiData: jest.fn() as AnyMock,
  getTrackPresetState: jest.fn() as AnyMock,
  getAudioTracksForProject: jest.fn() as AnyMock,
  getDb: jest.fn() as AnyMock,
  getAllTransitionTrackEngineIds: jest.fn() as AnyMock,
  getFxPresetData: jest.fn() as AnyMock,
};

// Mock ipcMain handlers storage
const ipcHandlers: Map<string, (...args: unknown[]) => Promise<unknown>> = new Map();

// Mock electron
jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: jest.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
  dialog: {
    showOpenDialog: jest.fn(),
  },
  shell: {
    openExternal: jest.fn(),
  },
  app: {
    getPath: jest.fn().mockReturnValue('/mock/app/path'),
  },
}));

// Mock the engine
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => Promise.resolve(mockEngine)),
}));

// Mock project binding service
jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

// Mock ipc module
jest.mock('../ipc', () => ({
  registerTrackIdMapping: jest.fn(),
  registerSampleTrackIdMapping: jest.fn(),
  registerTrackIdMappingIfNeeded: jest.fn(),
  clearTrackIdMappings: jest.fn(),
  clearAllTrackIdMappings: jest.fn(),
  clearSingleTrackIdMapping: jest.fn(),
  dumpTrackIdMappings: jest.fn(),
}));

// Mock PlaybackRuleEngine - by default loop-a is NOT playing
const mockPlaybackRuleEngine = {
  getAllDeckStates: jest.fn(() => new Map([
    ['loop-a', { isPlaying: false, deckId: 'loop-a', activeContent: { type: 'none', contentId: '', trackIds: [] } }],
    ['loop-b', { isPlaying: false, deckId: 'loop-b', activeContent: { type: 'none', contentId: '', trackIds: [] } }],
    ['transition', { isPlaying: false, deckId: 'transition', activeContent: { type: 'none', contentId: '', trackIds: [] } }],
  ])),
  setActiveContent: (jest.fn() as AnyMock).mockResolvedValue(undefined),
  stopDeck: (jest.fn() as AnyMock).mockResolvedValue({ success: true }),
  setOnPlaybackStalled: jest.fn(),
  isDeckCurrentlyPlaying: jest.fn(() => false),
  syncPlayingState: jest.fn(),
};

jest.mock('../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: jest.fn(() => mockPlaybackRuleEngine),
}));

// Mock analytics
jest.mock('../services/analytics', () => ({
  trackSurgeCheck: jest.fn(),
  trackPresetsInstall: jest.fn(),
  trackWizardStarted: jest.fn(),
  trackWizardCompleted: jest.fn(),
  trackWizardStep: jest.fn(),
  trackAccountCreated: jest.fn(),
}));

// Mock contract-prompt-service so the IPC handler can be tested without
// hitting the LLM. Tests inspect the mock's call arguments to verify that
// sibling-scene context is plumbed through correctly.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGenerateContractFromPrompt: AnyMock = jest.fn() as AnyMock;
jest.mock('../../music-engine/services/contract-prompt-service', () => ({
  generateContractFromPrompt: (...args: unknown[]) => mockGenerateContractFromPrompt(...args),
}));

// Mock surge manager
jest.mock('../surge-manager', () => ({
  surgeManager: {
    checkInstallation: jest.fn(() => Promise.resolve({ installed: true })),
  },
}));

// Mock connection manager
jest.mock('../index', () => ({
  getConnectionManager: jest.fn(),
}));

// Mock database for transition service
const mockDbRun = jest.fn() as AnyMock;
const mockDbGet = jest.fn() as AnyMock;
const mockDbAll = jest.fn() as AnyMock;
const mockDbPrepare = jest.fn(() => ({
  run: mockDbRun,
  get: mockDbGet,
  all: mockDbAll,
})) as AnyMock;
const mockDb = {
  prepare: mockDbPrepare,
};

// Mock audio engine manager
jest.mock('../services/audio-engine-manager', () => ({
  getAudioEngineManager: jest.fn(() => ({
    isRunning: jest.fn(() => true),
    getStatus: jest.fn(() => Promise.resolve({ status: 'running', pid: 1234, port: 9998 })),
    start: jest.fn(() => Promise.resolve({ status: 'running', pid: 1234, port: 9998 })),
    stop: jest.fn(() => Promise.resolve(undefined)),
    restart: jest.fn(() => Promise.resolve({ status: 'running', pid: 1234, port: 9998 })),
  })),
}));

// Mock engine state manager
jest.mock('../services/engine-state-manager', () => ({
  getEngineStateManager: jest.fn(() => ({
    getState: jest.fn(() => ({ connected: true })),
    refreshState: jest.fn(() => Promise.resolve(undefined)),
  })),
}));

// Mock fs/promises
jest.mock('fs/promises', () => ({
  readdir: jest.fn(() => Promise.resolve([])),
  mkdir: jest.fn(() => Promise.resolve(undefined)),
  copyFile: jest.fn(() => Promise.resolve(undefined)),
  unlink: jest.fn(() => Promise.resolve(undefined)),
  readFile: jest.fn(() => Promise.resolve('{}')),
}));

// Mock fs
jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(true),
}));

// Mock child_process
jest.mock('child_process', () => ({
  exec: jest.fn((cmd: string, cb: (err: Error | null, result: { stdout: string }) => void) => {
    cb(null, { stdout: 'Python 3.9.0' });
  }),
}));

// Mock sample library service
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockSampleLibraryService: Record<string, Mock<(...args: any[]) => any>> = {
  getSampleTrackById: jest.fn() as AnyMock,
  getSampleById: jest.fn() as AnyMock,
  createSampleTrack: jest.fn() as AnyMock,
  updateSampleTrack: jest.fn() as AnyMock,
  deleteSampleTrack: jest.fn() as AnyMock,
  getSampleTracksForScene: (jest.fn() as AnyMock).mockReturnValue([]),
  getSampleTracksForTransition: (jest.fn() as AnyMock).mockReturnValue([]),
  getSampleWithTrack: jest.fn() as AnyMock,
  getAllSamples: (jest.fn() as AnyMock).mockReturnValue([]),
};

jest.mock('../services/sample-library-service', () => ({
  getSampleLibraryService: jest.fn(() => mockSampleLibraryService),
}));

describe('setup-handlers', () => {
  beforeEach(() => {
    // Reset all mocks
    jest.clearAllMocks();
    ipcHandlers.clear();

    // Create fresh mock engine
    mockEngine = createMockEngine();

    // Setup default mock responses
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.setTrackMute.mockResolvedValue({ ok: true });
    mockEngine.setTrackSolo.mockResolvedValue({ ok: true });
    mockEngine.clearAllSolos.mockResolvedValue({ ok: true });
    mockEngine.setTrackVolume.mockResolvedValue({ ok: true });
    mockEngine.setTrackPan.mockResolvedValue({ ok: true });
    mockEngine.createTrack.mockResolvedValue({ ok: true, data: '1001' });
    mockEngine.deleteTrack.mockResolvedValue({ ok: true, data: true });
    mockEngine.deleteAllTracks.mockResolvedValue({ ok: true, data: { deleted: 0 } });
    mockEngine.deleteAllScenes.mockResolvedValue({ ok: true, data: { deleted: 0 } });
    mockEngine.getOrCreateScene.mockResolvedValue({ ok: true, data: { id: 'scene-1' } });
    // Bus architecture methods
    mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [{ id: 'engine-scene-1', name: 'Scene 1', trackIds: [] }] });
    mockEngine.addTrackToScene.mockResolvedValue({ ok: true });
    mockEngine.createScene.mockResolvedValue({ ok: true, data: 'engine-scene-1' });
    mockEngine.assignSceneToDeck.mockResolvedValue({ ok: true });
    mockEngine.renameScene.mockResolvedValue({ ok: true });
    mockEngine.midiPanic.mockResolvedValue({ ok: true });
    mockEngine.deckAddTrack.mockResolvedValue({ ok: true });
    mockEngine.loadPlugin.mockResolvedValue({ ok: true, data: 0 });
    mockEngine.setPluginState.mockResolvedValue({ ok: true });
    mockEngine.createMidiClip.mockResolvedValue({ ok: true });
    mockEngine.projectSave.mockResolvedValue({ ok: true });
    mockEngine.projectLoad.mockResolvedValue({ ok: true });
    mockEngine.transportGetState.mockResolvedValue({ ok: true, data: { isPlaying: false } });
    mockEngine.transportPrepare.mockResolvedValue({ ok: true, data: { graphReady: true } });
    mockEngine.transportIsGraphReady.mockResolvedValue({ ok: true, data: { graphReady: true } });
    mockEngine.addAudioClip.mockResolvedValue({ ok: true, data: 'clip-1' });
    mockEngine.isConnected.mockReturnValue(true);
    mockEngine.activateScene.mockResolvedValue({ ok: true });

    // Setup default project binding service responses
    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-1',
      name: 'Test Project',
      tempo: 120,
      boundProjectPath: '/path/to/project.sas',
      activeSceneId: 'scene-1',
      timeSignatureNum: 4,
      timeSignatureDen: 4,
    });
    mockProjectBindingService.getProjectScenes.mockResolvedValue([
      {
        id: 'scene-1',
        name: 'Scene 1',
        displayName: 'Scene 1',
        position: 0,
        color: '#ff0000',
        chordProgressionId: null,
        lengthBars: 4,
        startBar: 0,
        collapsed: false,
        createdAt: '2024-01-01T00:00:00Z',
      },
    ]);
    mockProjectBindingService.getSceneTracks.mockResolvedValue([]);
    mockProjectBindingService.getSceneMusicalContext.mockResolvedValue({
      key: null,
      mode: null,
      genre: null,
      chords: null,
      barsPerChord: null,
    });
    mockProjectBindingService.getTrackMidiData.mockResolvedValue([]);
    mockProjectBindingService.getTrackPresetState.mockResolvedValue(null);
    mockProjectBindingService.getAudioTracksForProject.mockResolvedValue([]);
    mockProjectBindingService.getDb.mockReturnValue(mockDb);
    mockProjectBindingService.getAllTransitionTrackEngineIds.mockResolvedValue([]);
    mockProjectBindingService.getFxPresetData.mockResolvedValue(null);
  });

  afterEach(() => {
    jest.resetModules();
  });

  describe('registerSetupHandlers', () => {
    it('should register all required IPC handlers', async () => {
      // Import and register handlers
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();

      // Check key handlers are registered
      expect(ipcHandlers.has('synth-track:load-to-engine')).toBe(true);
      expect(ipcHandlers.has('audio-track:load-to-engine')).toBe(true);
      expect(ipcHandlers.has('setup:check-audio-engine')).toBe(true);
      expect(ipcHandlers.has('engine:getState')).toBe(true);
    });
  });

  describe('S-591C: the legacy load and render bodies are gone (no legacy project is ever bound, D-672)', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('with no project open, the load passes and the render cache answer "no project" without touching the engine', async () => {
      const call = async (ch: string, ...args: unknown[]): Promise<unknown> =>
        ipcHandlers.get(ch)?.({} as Electron.IpcMainInvokeEvent, ...args);
      expect(await call('synth-track:load-to-engine', 'scene-1')).toEqual({ success: false, error: 'No project bound', tracksLoaded: 0 });
      expect(await call('audio-track:load-to-engine', 'scene-1')).toEqual({ success: false, error: 'No active project', tracksLoaded: 0 });
      expect(await call('synth-track:sync-bulk-tracks', 'scene-1')).toEqual({ success: false, error: 'No active project' });
      expect(await call('sample-track:load-to-engine', 'st-1')).toEqual({ success: false, error: 'No project bound' });
      for (const ch of ['render:getBySource', 'render:getOrCreate', 'render:checkStale', 'render:getStats']) {
        expect(await call(ch, {})).toEqual({ success: false, error: 'No project bound' });
      }
      expect(await call('deck-assignment:get-active', 'loop-a')).toEqual({ success: false, error: 'No project bound', assignment: null });
      expect(await call('deck-assignment:get-all-active')).toEqual({ success: false, error: 'No project bound', assignments: [] });
      expect(mockEngine.getTrackList).not.toHaveBeenCalled();
    });
  });

  describe('synth-track:invalidate-engine-map', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should force full reload on next scene switch', async () => {
      const handler = ipcHandlers.get('synth-track:invalidate-engine-map');
      const result = await handler?.({} as Electron.IpcMainInvokeEvent) as { success: boolean };

      expect(result.success).toBe(true);
    });
  });

  describe('setup:check-audio-engine', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should return engine status when running', async () => {
      const handler = ipcHandlers.get('setup:check-audio-engine');
      const result = await handler?.({} as Electron.IpcMainInvokeEvent) as {
        status: string;
        running: boolean;
        pid?: number;
        port?: number;
      };

      expect(result.running).toBe(true);
      expect(result.status).toBe('running');
      expect(result.pid).toBe(1234);
      expect(result.port).toBe(9998);
    });
  });

  describe('setup:start-audio-engine', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should start the audio engine', async () => {
      const handler = ipcHandlers.get('setup:start-audio-engine');
      const result = await handler?.({} as Electron.IpcMainInvokeEvent) as {
        success: boolean;
        status: string;
      };

      expect(result.success).toBe(true);
      expect(result.status).toBe('running');
    });
  });

  describe('setup:stop-audio-engine', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should stop the audio engine', async () => {
      const handler = ipcHandlers.get('setup:stop-audio-engine');
      const result = await handler?.({} as Electron.IpcMainInvokeEvent) as { success: boolean };

      expect(result.success).toBe(true);
    });
  });

  describe('engine:getState', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should return current engine state', async () => {
      const handler = ipcHandlers.get('engine:getState');
      const result = await handler?.({} as Electron.IpcMainInvokeEvent) as {
        success: boolean;
        state: { connected: boolean };
      };

      expect(result.success).toBe(true);
      expect(result.state.connected).toBe(true);
    });
  });

  describe('engine:refreshState', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should refresh and return engine state', async () => {
      const handler = ipcHandlers.get('engine:refreshState');
      const result = await handler?.({} as Electron.IpcMainInvokeEvent) as {
        success: boolean;
        state: { connected: boolean };
      };

      expect(result.success).toBe(true);
      expect(result.state).toBeDefined();
    });
  });

  describe('sample-track:load-to-engine handler registration', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should register sample-track:load-to-engine handler', () => {
      expect(ipcHandlers.has('sample-track:load-to-engine')).toBe(true);
    });

    it('should have handler that requires sampleTrackId parameter', async () => {
      const handler = ipcHandlers.get('sample-track:load-to-engine');
      expect(handler).toBeDefined();

      // Call without parameter should still return a response (error handling)
      const result = await handler?.({} as Electron.IpcMainInvokeEvent, '') as { success: boolean };
      // The handler should handle empty/missing parameter gracefully
      expect(result).toBeDefined();
    });
  });

  describe('sample-track:get-for-scene handler', () => {
    beforeEach(async () => {
      mockSampleLibraryService.getSampleTracksForScene = jest.fn();
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should register sample-track:get-for-scene handler', () => {
      expect(ipcHandlers.has('sample-track:get-for-scene')).toBe(true);
    });

    it('should return tracks for a scene', async () => {
      const mockTracks = [
        { id: 'track-1', sceneId: 'scene-1', displayName: 'Track 1' },
        { id: 'track-2', sceneId: 'scene-1', displayName: 'Track 2' },
      ];
      mockSampleLibraryService.getSampleTracksForScene.mockReturnValue(mockTracks);

      const handler = ipcHandlers.get('sample-track:get-for-scene');
      const result = await handler?.({} as Electron.IpcMainInvokeEvent, 'scene-1') as {
        success: boolean;
        tracks: unknown[];
      };

      expect(result.success).toBe(true);
      expect(result.tracks).toEqual(mockTracks);
      expect(mockSampleLibraryService.getSampleTracksForScene).toHaveBeenCalledWith('scene-1', 'project-1');
    });

    it('should return empty array when no tracks found', async () => {
      mockSampleLibraryService.getSampleTracksForScene.mockReturnValue([]);

      const handler = ipcHandlers.get('sample-track:get-for-scene');
      const result = await handler?.({} as Electron.IpcMainInvokeEvent, 'scene-no-tracks') as {
        success: boolean;
        tracks: unknown[];
      };

      expect(result.success).toBe(true);
      expect(result.tracks).toEqual([]);
    });
  });

  describe('performanceDeck handlers (D-674: Deck B retired)', () => {
    it('registers no performanceDeck:* channel', async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
      expect([...ipcHandlers.keys()].filter((ch) => ch.startsWith('performanceDeck:'))).toEqual([]);
    });
  });

  describe('deck-assignment:load-scene-to-deck (D-674: Deck B is retired)', () => {
    /**
     * D-674 + D-499 (headless): the Load button's IPC refuses a loop-b load with DECK_B_RETIRED before any work, the
     * shape deck:play gives. Before D-674 a loop-b load loaded the scene's sample tracks, bounced it
     * (performanceDeck.loadScene) and saved the render; all of that is gone.
     */
    const mockSampleLibraryServiceForDeck = {
      getSampleTracksForScene: jest.fn() as AnyMock,
      getSampleWithTrack: jest.fn() as AnyMock,
    };

    beforeEach(async () => {
      jest.resetModules();
      jest.mock('../services/sample-library-service', () => ({
        getSampleLibraryService: jest.fn(() => mockSampleLibraryServiceForDeck),
      }));
      mockSampleLibraryServiceForDeck.getSampleTracksForScene.mockReturnValue([]);

      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should register deck-assignment:load-scene-to-deck handler', () => {
      expect(ipcHandlers.has('deck-assignment:load-scene-to-deck')).toBe(true);
    });

    it('refuses a loop-b load with DECK_B_RETIRED before any work (no sample tracks, no engine call, no render)', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({
        id: 'project-1',
        name: 'Test Project',
        tempo: 120,
        timeSignatureNum: 4,
        timeSignatureDen: 4,
      });
      (mockEngine as unknown as { performanceDeckLoadScene: AnyMock }).performanceDeckLoadScene = jest.fn() as AnyMock;
      for (const fn of Object.values(mockEngine as unknown as Record<string, unknown>)) {
        if (jest.isMockFunction(fn)) fn.mockClear();
      }

      const handler = ipcHandlers.get('deck-assignment:load-scene-to-deck');
      const result = await handler?.({} as Electron.IpcMainInvokeEvent, { deckId: 'loop-b', sceneId: 'scene-1' });

      expect(result).toEqual({
        success: false,
        error: 'Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport.',
        code: 'DECK_B_RETIRED',
      });
      // (the IPC wrapper's own gates may read the bound project; the load itself reads nothing: deck-load-identity.s468)
      expect(mockSampleLibraryServiceForDeck.getSampleTracksForScene).not.toHaveBeenCalled();
      const engineCalls = Object.entries(mockEngine as unknown as Record<string, unknown>)
        .filter(([, fn]) => jest.isMockFunction(fn) && fn.mock.calls.length > 0)
        .map(([name]) => name);
      expect(engineCalls).toEqual([]);
    });
  });

  describe('project-binding:save-scene-genre', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should register the handler', () => {
      expect(ipcHandlers.has('project-binding:save-scene-genre')).toBe(true);
    });

    it('#601 (D-872): off a core project answers the typed no-project refusal and writes nothing (no legacy project is ever bound, D-672)', async () => {
      const mockSaveSceneGenre = (jest.fn() as AnyMock).mockRejectedValue(new Error('the binding store must not be asked'));
      mockProjectBindingService.saveSceneGenre = mockSaveSceneGenre;

      const handler = ipcHandlers.get('project-binding:save-scene-genre');
      for (const genre of ['Electronic', null]) {
        const result = await handler?.({} as Electron.IpcMainInvokeEvent, 'scene-1', genre) as { success: boolean; errorCode?: string };
        expect(result).toMatchObject({ success: false, errorCode: 'no_project_bound' });
      }
      expect(mockSaveSceneGenre).not.toHaveBeenCalled();
    });
  });

  describe('project-binding:save-scene-extraction-audit', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('should register the handler', () => {
      expect(ipcHandlers.has('project-binding:save-scene-extraction-audit')).toBe(true);
    });

    it('#601 (D-872): off a core project answers the typed no-project refusal and writes nothing (no legacy project is ever bound, D-672)', async () => {
      const mockSaveSceneExtractionAudit = (jest.fn() as AnyMock).mockRejectedValue(new Error('the binding store must not be asked'));
      mockProjectBindingService.saveSceneExtractionAudit = mockSaveSceneExtractionAudit;

      const handler = ipcHandlers.get('project-binding:save-scene-extraction-audit');
      for (const extracted of [
        { key: 'C', progression: 'I-IV-V-I', bpm: '120', genre: 'Pop' },
        { key: null, progression: null, bpm: null, genre: null },
      ]) {
        const result = await handler?.({} as Electron.IpcMainInvokeEvent, 'scene-1', extracted) as { success: boolean; errorCode?: string };
        expect(result).toMatchObject({ success: false, errorCode: 'no_project_bound' });
      }
      expect(mockSaveSceneExtractionAudit).not.toHaveBeenCalled();
    });
  });

  describe('getTrackLoadingState', () => {
    beforeEach(async () => {
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('returns isLoading=false when no loading is in progress', async () => {
      const { getTrackLoadingState } = await import('../setup-handlers');
      const state = getTrackLoadingState();
      expect(state.isLoading).toBe(false);
      expect(state.promise).toBeNull();
    });

    it('is exported and callable before registerSetupHandlers', async () => {
      // Reset module to test the fallback path
      jest.resetModules();
      const mod = await import('../setup-handlers');
      // Before registerSetupHandlers sets the closure, the fallback should return safe defaults
      const state = mod.getTrackLoadingState();
      expect(state.isLoading).toBe(false);
      expect(state.promise).toBeNull();
    });
  });

  describe("IPC 'contract-prompt:generate' — sibling-scene plumbing", () => {
    beforeEach(async () => {
      mockGenerateContractFromPrompt.mockReset().mockResolvedValue({
        success: true,
        parameters: {
          bpm: 120,
          key: { tonic: 'C', mode: 'major' },
          style: 'pop',
          genre: 'pop',
          progression: ['I', 'V', 'vi', 'IV'],
        },
        chords: ['C:maj'],
        effectiveBars: 4,
      });
      const { registerSetupHandlers } = await import('../setup-handlers');
      registerSetupHandlers();
    });

    it('passes undefined siblings when no scenes have a key set', async () => {
      mockProjectBindingService.getProjectScenes.mockResolvedValue([
        { id: 'scene-1', name: 'Empty', position: 0, lengthBars: 4 },
      ]);
      mockProjectBindingService.getSceneMusicalContext.mockResolvedValue({
        key: null,
        mode: null,
        genre: null,
        chords: null,
        barsPerChord: null,
      });

      const handler = ipcHandlers.get('contract-prompt:generate');
      await handler!({}, { prompt: 'first scene', bars: 4 });

      const siblingsArg = mockGenerateContractFromPrompt.mock.calls[0][2];
      expect(siblingsArg).toBeUndefined();
    });

    it("defaults barsAuthority to 'prompt' when the param is omitted", async () => {
      mockProjectBindingService.getProjectScenes.mockResolvedValue([]);

      const handler = ipcHandlers.get('contract-prompt:generate');
      await handler!({}, { prompt: 'fresh idea', bars: 8 });

      const optionsArg = mockGenerateContractFromPrompt.mock.calls[0][3];
      // Migration 078 (P6): the handler also threads meterAuthority + the
      // scene's stored meter alongside barsAuthority.
      expect(optionsArg).toEqual({
        barsAuthority: 'prompt',
        meterAuthority: 'prompt',
        timeSignature: '4/4',
      });
    });

    it("forwards barsAuthority:'caller' to the service (stored-prompt regeneration)", async () => {
      mockProjectBindingService.getProjectScenes.mockResolvedValue([]);

      const handler = ipcHandlers.get('contract-prompt:generate');
      await handler!({}, { prompt: '8 bars in f minor', bars: 16, barsAuthority: 'caller' });

      const optionsArg = mockGenerateContractFromPrompt.mock.calls[0][3];
      expect(optionsArg).toEqual({
        barsAuthority: 'caller',
        meterAuthority: 'prompt',
        timeSignature: '4/4',
      });
    });
  });
});
