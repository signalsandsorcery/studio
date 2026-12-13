/**
 * Regression tests for the Intel Mac cold-start scene orphan bug.
 *
 * Verified here:
 *
 * (S-591C: the legacy `binding:bindWithPath` and its atomic default-scene cases are removed.)
 *
 * 2. `binding:openProject` repairs orphaned DB scenes on re-open. If the DB
 *    has a scene whose engine_item_id is NULL (or stale), the handler must
 *    call engine.getOrCreateScene(sceneId) and update the DB before returning,
 *    so the renderer can safely add tracks. This runs in the main process and
 *    is NOT gated by isAllSystemsConnected, so it fires during Intel cold-start
 *    when the existing renderer-side recovery cannot.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

// ---------------------------------------------------------------------------
// Shared in-memory state used by mocks
// ---------------------------------------------------------------------------
const ipcHandlers: Map<string, (...args: unknown[]) => Promise<unknown>> = new Map();

/**
 * Minimal in-memory loop_sections row store keyed by DB scene UUID.
 * We track engine_item_id writes so assertions can verify the atomic update.
 */
interface MockLoopSectionRow {
  id: string;
  project_id: string;
  name: string;
  engine_item_id: string | null;
}
const loopSections: Map<string, MockLoopSectionRow> = new Map();

/** All updateSceneEngineItemId calls observed, for assertion. */
const updateSceneEngineItemIdCalls: Array<{ dbSceneId: string; engineSceneId: string }> = [];

/** engine.getOrCreateScene invocations, for assertion. */
const getOrCreateSceneCalls: string[] = [];

/** Scenes that the mock engine pretends to have. Name -> engine item ID. */
const engineSceneRegistry: Map<string, string> = new Map();

/** Controls whether getOrCreateScene returns an error (for failure-mode tests). */
let getOrCreateSceneShouldFail = false;

// ---------------------------------------------------------------------------
// Electron mock (same pattern as ipc-duplicate-project-name.test.ts)
// ---------------------------------------------------------------------------
jest.mock('../services/analytics', () => new Proxy({}, { get: () => jest.fn() }));

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: jest.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
  BrowserWindow: {
    getAllWindows: jest.fn(() => []),
  },
  shell: {
    openExternal: jest.fn(),
    openPath: jest.fn(),
  },
  dialog: {
    showOpenDialog: jest.fn(),
    showSaveDialog: jest.fn(),
  },
  app: {
    getPath: jest.fn(() => '/mock/app/path'),
    getName: jest.fn(() => 'signals-and-sorcery'),
    getVersion: jest.fn(() => '1.0.0'),
  },
}));

// ---------------------------------------------------------------------------
// engine-id-migration-service mock — captures every engine_item_id write
// ---------------------------------------------------------------------------
jest.mock('../services/engine-id-migration-service', () => ({
  updateSceneEngineItemId: jest.fn((_db: unknown, dbSceneId: string, engineSceneId: string) => {
    updateSceneEngineItemIdCalls.push({ dbSceneId, engineSceneId });
    const row = loopSections.get(dbSceneId);
    if (row) {
      row.engine_item_id = engineSceneId;
    }
  }),
  getEngineItemId: jest.fn(() => null),
}));

// ---------------------------------------------------------------------------
// project-binding-service mock — minimal shape needed by the handlers
// ---------------------------------------------------------------------------
const mockCurrentProjectRef: { current: { id: string; name: string; tempo?: number; boundProjectPath?: string | null } | null } = { current: null };

const mockProjectBindingService = {
  getCurrentProject: jest.fn(() => mockCurrentProjectRef.current),
  getProjectById: jest.fn(() => null),
  getProjectForBinding: jest.fn((id: string) => mockCurrentProjectRef.current && mockCurrentProjectRef.current.id === id ? mockCurrentProjectRef.current : null),
  projectNameExists: jest.fn(() => false),
  getProjectByName: jest.fn(() => null),
  forceProjectSwitch: jest.fn(),
};

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

// ---------------------------------------------------------------------------
// The legacy engine mock — records getOrCreateScene calls and simulates state
// ---------------------------------------------------------------------------
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => Promise.resolve({
    isConnected: jest.fn(() => true),
    projectNew: jest.fn(() => Promise.resolve({ ok: true })),
    projectLoad: jest.fn(() => Promise.resolve({ ok: true })),
    projectSave: jest.fn(() => Promise.resolve({ ok: true })),
    projectGetInfo: jest.fn(() => Promise.resolve({ ok: true, data: null })),
    transportStop: jest.fn(() => Promise.resolve({ ok: true })),
    getTrackList: jest.fn(() => Promise.resolve({ ok: true, data: [] })),
    getSceneList: jest.fn(() => Promise.resolve({
      ok: true,
      data: Array.from(engineSceneRegistry.entries()).map(([name, id]) => ({ id, name })),
    })),
    createScene: jest.fn(() => Promise.resolve({ ok: true, data: 'engine-scene-created' })),
    getOrCreateScene: jest.fn((sceneId: string) => {
      getOrCreateSceneCalls.push(sceneId);
      if (getOrCreateSceneShouldFail) {
        return Promise.resolve({ ok: false, error: 'engine down' });
      }
      const existing = engineSceneRegistry.get(sceneId);
      if (existing) {
        return Promise.resolve({ ok: true, data: { sceneId: existing, created: false } });
      }
      const newEngineId = `engine-${sceneId}`;
      engineSceneRegistry.set(sceneId, newEngineId);
      return Promise.resolve({ ok: true, data: { sceneId: newEngineId, created: true } });
    }),
    assignSceneToDeck: jest.fn(() => Promise.resolve({ ok: true })),
    deckAddTrack: jest.fn(() => Promise.resolve({ ok: true })),
    deckSetGlobalBPM: jest.fn(() => Promise.resolve({ ok: true })),
  })),
  onSharedEngineEvent: jest.fn(),
}));

// ---------------------------------------------------------------------------
// Remaining dependency mocks (same shape as sibling tests)
// ---------------------------------------------------------------------------
jest.mock('../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: jest.fn(() => ({
    getAllDeckStates: jest.fn(() => new Map()),
    setOnPlaybackStalled: jest.fn(),
    isDeckCurrentlyPlaying: jest.fn(() => false),
    syncPlayingState: jest.fn(),
    stopAllDecks: jest.fn(() => Promise.resolve()),
  })),
}));

jest.mock('../index', () => ({
  getConnectionManager: jest.fn(),
  store: { get: jest.fn(), set: jest.fn() },
}));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../config-store', () => jest.requireMock('../index'));

jest.mock('../connection-manager', () => ({ ConnectionManager: jest.fn() }));

jest.mock('../tool-validator', () => ({
  toolValidator: { validate: jest.fn(() => ({ valid: true })) },
}));

jest.mock('../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn(() => '/mock/user/data'),
}));

// binding:openProject gates on the outgoing project's save prompt before it
// reaches the recovery code under test. Stub it to 'clean' (nothing to save →
// proceed). This also keeps the real module out of the graph (it reached the
// legacy export's archiver, which read `fs.native` and blew up against the
// partial `fs` mock below; S-591C deleted that export).
jest.mock('../services/save-prompt-service', () => ({
  promptSaveIfDirty: jest.fn(async () => 'clean'),
}));

// fs.existsSync is used in binding:openProject to probe the bound project path.
// Our tests use fabricated paths, so we stub it to always report "exists".
jest.mock('fs', () => ({
  existsSync: jest.fn(() => true),
  readFileSync: jest.fn(() => ''),
  writeFileSync: jest.fn(),
}));

// ---------------------------------------------------------------------------
// Test setup helpers

const mockConnectionManager = {
  on: jest.fn(),
  getConnectionStatus: jest.fn(() => ({ connected: true })),
};

const mockWindow = {
  webContents: { send: jest.fn() },
  isDestroyed: jest.fn(() => false),
};

async function getHandler(channel: string): Promise<(...args: unknown[]) => Promise<unknown>> {
  const { setupIPC } = await import('../ipc');
  setupIPC(
    mockWindow as unknown as Electron.BrowserWindow,
    mockConnectionManager as unknown as Parameters<typeof setupIPC>[1]
  );
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`Handler not registered: ${channel}`);
  return handler;
}

beforeEach(() => {
  jest.clearAllMocks();
  ipcHandlers.clear();
  loopSections.clear();
  updateSceneEngineItemIdCalls.length = 0;
  getOrCreateSceneCalls.length = 0;
  engineSceneRegistry.clear();
  getOrCreateSceneShouldFail = false;
  mockCurrentProjectRef.current = null;
});

afterEach(() => {
  jest.resetModules();
});

// ===========================================================================
describe('binding:openProject — loading overlay is immediate', () => {
  function loadingStateCalls(): Array<{ loading: boolean }> {
    return mockWindow.webContents.send.mock.calls
      .filter((c: unknown[]) => c[0] === 'project:loadingState')
      .map((c: unknown[]) => c[1] as { loading: boolean });
  }

  it('broadcasts loading:true before the save gate runs', async () => {
    const handler = await getHandler('binding:openProject');
    const { promptSaveIfDirty } = await import('../services/save-prompt-service');
    const gate = promptSaveIfDirty as jest.MockedFunction<typeof promptSaveIfDirty>;

    mockCurrentProjectRef.current = {
      id: 'proj-spinner',
      name: 'SpinnerProject',
      tempo: 120,
      boundProjectPath: '/mock/projects/spinner.sas',
    };

    await handler({} as Electron.IpcMainInvokeEvent, 'proj-spinner');

    const sendOrder = mockWindow.webContents.send.mock.invocationCallOrder;
    const firstLoadingIdx = mockWindow.webContents.send.mock.calls.findIndex(
      (c: unknown[]) => c[0] === 'project:loadingState' && (c[1] as { loading: boolean }).loading === true
    );
    expect(firstLoadingIdx).toBeGreaterThanOrEqual(0);
    expect(gate).toHaveBeenCalled();
    expect(sendOrder[firstLoadingIdx]).toBeLessThan(gate.mock.invocationCallOrder[0]);
    // ...and the overlay is cleared once the switch finishes.
    const calls = loadingStateCalls();
    expect(calls[0]).toEqual({ loading: true });
    expect(calls[calls.length - 1]).toEqual({ loading: false });
  });

  // S-871 (jest-zero review MED-1): a switch refused before it takes over the overlay still lowers it
  it('clears the overlay when a legacy open is refused because a copy is being made (CONVERT_RUN_IN_PROGRESS)', async () => {
    const handler = await getHandler('binding:openProject');
    const { takeConvertRunLock, releaseConvertRunLock, CONVERT_RUN_ERROR_CODE } = await import('../services/convert/run-lock');
    const token = takeConvertRunLock('s871-med1');
    expect(token).not.toBeNull();
    try {
      const result = await handler({} as Electron.IpcMainInvokeEvent, 'proj-legacy') as { success: boolean; errorCode?: string };
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe(CONVERT_RUN_ERROR_CODE);
      const calls = loadingStateCalls();
      expect(calls[0]).toEqual({ loading: true });
      expect(calls[calls.length - 1]).toEqual({ loading: false });
    } finally {
      if (token) releaseConvertRunLock(token);
    }
  });

  it('clears the overlay when a core id is not a project package (NOT_A_PACKAGE)', async () => {
    const handler = await getHandler('binding:openProject');
    const result = await handler({} as Electron.IpcMainInvokeEvent, 'core:/mock/not-a-package.txt') as { success: boolean; errorCode?: string };
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('NOT_A_PACKAGE');
    const calls = loadingStateCalls();
    expect(calls[0]).toEqual({ loading: true });
    expect(calls[calls.length - 1]).toEqual({ loading: false });
  });

  it('clears the overlay when the user cancels the save gate', async () => {
    const handler = await getHandler('binding:openProject');
    const { promptSaveIfDirty } = await import('../services/save-prompt-service');
    (promptSaveIfDirty as jest.MockedFunction<typeof promptSaveIfDirty>).mockResolvedValueOnce('cancelled');

    const result = await handler({} as Electron.IpcMainInvokeEvent, 'proj-any') as {
      success: boolean;
      cancelled?: boolean;
    };

    expect(result).toEqual({ success: false, cancelled: true, error: 'Switch cancelled' });
    expect(loadingStateCalls()).toEqual([{ loading: true }, { loading: false }]);
  });

  // S-903 (red team NIT): a THROW (not only a returned failure) still lowers the overlay
  it('clears the overlay when the save gate throws', async () => {
    const handler = await getHandler('binding:openProject');
    const { promptSaveIfDirty } = await import('../services/save-prompt-service');
    (promptSaveIfDirty as jest.MockedFunction<typeof promptSaveIfDirty>).mockRejectedValueOnce(new Error('save gate broke'));

    await expect(handler({} as Electron.IpcMainInvokeEvent, 'proj-any')).rejects.toThrow('save gate broke');
    expect(loadingStateCalls()).toEqual([{ loading: true }, { loading: false }]);
  });
});
