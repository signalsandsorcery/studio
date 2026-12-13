/**
 * Project switch closes every plugin/FX editor window BEFORE the engine
 * unloads the outgoing project (S-046, D-031).
 *
 * Steve: "Also switch projects should kill the GUIs right?"
 *
 * cleanupForProjectSwitch() is the one teardown every engine-replacing path
 * runs right before projectLoad / projectNew (the core session's open and new;
 * S-591C removed the legacy launch, bindWithPath and switch bodies), so the
 * close-all lives there. Pinned:
 *   - cleanupForProjectSwitch calls it (covers the new / open paths);
 *   - a refused legacy switch closes nothing.
 */

const callOrder: string[] = [];
const engineMock = {
  transportStop: jest.fn(),
  projectSave: jest.fn(),
  projectLoad: jest.fn(),
  getTrackList: jest.fn(),
  getSceneList: jest.fn(),
  assignSceneToDeck: jest.fn(),
  deckAddTrack: jest.fn(),
  deckSetGlobalBPM: jest.fn(),
  closeAllPluginEditors: jest.fn(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => engineMock),
  emitSyntheticEngineEvent: jest.fn(),
}));

const mockGetProjectForBinding = jest.fn();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getProjectForBinding: (...args: unknown[]) => mockGetProjectForBinding(...args),
    forceProjectSwitch: jest.fn(), // S-242: the instant binding is forced
  },
}));
jest.mock('../plugin-registry', () => ({
  PluginRegistry: { getInstance: () => ({ getActivePlugins: () => [] }) },
}));
jest.mock('../track-pool-service', () => ({
  getTrackPoolService: () => ({
    drain: jest.fn(async () => {
      callOrder.push('pool-drain');
    }),
    initialize: jest.fn(async () => {}),
  }),
}));
jest.mock('../debounced-project-save', () => ({ flushPendingProjectSave: jest.fn(async () => {}) }));
jest.mock('../../index', () => ({ store: { get: jest.fn(() => undefined) } }));

import { cleanupForProjectSwitch, switchToProjectById } from '../project-switch-service';
import { __resetEngineSaveGuardForTesting } from '../engine-save-guard';

const PROJECT = {
  id: 'p1',
  name: 'My Set',
  tempo: 124,
  boundProjectPath: '/internal/p1.sasproj',
  boundEngineProjectId: 'guid-1',
};

beforeEach(() => {
  jest.clearAllMocks();
  __resetEngineSaveGuardForTesting();
  callOrder.length = 0;
  mockGetProjectForBinding.mockReturnValue(PROJECT);
  engineMock.transportStop.mockResolvedValue({ ok: true });
  engineMock.projectSave.mockResolvedValue({ ok: true });
  engineMock.projectLoad.mockImplementation(async () => {
    callOrder.push('projectLoad');
    return { ok: true };
  });
  engineMock.getTrackList.mockResolvedValue({ ok: true, data: [] });
  engineMock.getSceneList.mockResolvedValue({ ok: true, data: [] });
  engineMock.deckSetGlobalBPM.mockResolvedValue({ ok: true });
  engineMock.closeAllPluginEditors.mockImplementation(async () => {
    callOrder.push('closeAllPluginEditors');
    return { status: 'closed', closed: 2 };
  });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('project switch closes the outgoing project plugin editors', () => {

  it('cleanupForProjectSwitch closes every editor (the new / launch / bind paths)', async () => {
    await cleanupForProjectSwitch();
    expect(engineMock.closeAllPluginEditors).toHaveBeenCalledTimes(1);
    expect(callOrder[0]).toBe('closeAllPluginEditors');
  });

  it('an unknown project closes nothing', async () => {
    mockGetProjectForBinding.mockReturnValue(null);
    await switchToProjectById('nope');
    expect(engineMock.closeAllPluginEditors).not.toHaveBeenCalled();
  });
});
