/**
 * S-483 (re-read S-A, S-H): the app's real session deps (`defaultCoreProjectSessionDeps`), against the real
 * ProjectBindingService (the engine manager must not be reached):
 *   - applyBinding releases the in-memory legacy project (Trial 1), for a core open (null) and a core project alike;
 *   - while a core open runs ("opening"), resolveBoundProject() is null, not the outgoing legacy project;
 *   - cleanupForSwitch is the legacy cleanup. (#591 C: reopenLegacy went with the legacy outgoing project.)
 *   (S-880 P10b: the engine-swap deps, switchProfile / preflight / engineProfileKind, are gone with the switch.)
 *   (S-591C step 3: the service is in memory only; its legacy store, switch target and cache lock are gone.)
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('electron', () => ({
  app: { getPath: jest.fn((_: string) => '/tmp/sas-test'), on: jest.fn(), once: jest.fn() },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  ...(jest.requireActual('../../../audio-engine/engine-client') as object),
  getSharedEngine: jest.fn(async () => {
    throw new Error('tests never connect to an engine');
  }),
}));
jest.mock('../audio-engine-manager', () => ({ getAudioEngineManager: () => { throw new Error('the session deps never reach the engine manager'); } }));
const cleanupForProjectSwitch = jest.fn(async () => undefined);
jest.mock('../project-switch-service', () => ({
  cleanupForProjectSwitch,
}));

import { projectBindingService } from '../../../music-engine/services/project-binding-service';
import { defaultCoreProjectSessionDeps } from '../core-project-session';
import { setCoreProjectOpening, setCurrentCoreProject } from '../core-project-state';

describe('defaultCoreProjectSessionDeps (S-483 re-read S-A, S-H)', () => {
  const songA = (): void => {
    (projectBindingService as unknown as { currentProject: { id: string; name: string } | null }).currentProject = { id: 'proj-song-a', name: 'Song A' };
  };

  beforeEach(() => {
    songA();
    jest.clearAllMocks();
  });
  afterEach(() => {
    setCoreProjectOpening(false);
    setCurrentCoreProject(null);
    (projectBindingService as unknown as { currentProject: null }).currentProject = null;
  });

  it('applyBinding(null) and applyBinding(core project) release the in-memory legacy project', () => {
    const d = defaultCoreProjectSessionDeps();
    d.applyBinding(null);
    expect(projectBindingService.getCurrentProject()).toBeNull();
    songA();
    d.applyBinding({ projectId: 'core:/m/Beat.sasproject', projectName: 'Beat', path: '/m/Beat.sasproject' });
    expect(projectBindingService.getCurrentProject()).toBeNull();
  });

  it('while a core open runs, resolveBoundProject() is null (not the outgoing legacy project)', () => {
    expect(projectBindingService.resolveBoundProject()).toMatchObject({ id: 'proj-song-a' });
    setCoreProjectOpening(true);
    expect(projectBindingService.resolveBoundProject()).toBeNull();
    setCoreProjectOpening(false);
    expect(projectBindingService.resolveBoundProject()).toMatchObject({ id: 'proj-song-a' });
  });

  it('cleanupForSwitch is the legacy cleanup', async () => {
    const d = defaultCoreProjectSessionDeps();
    await d.cleanupForSwitch();
    expect(cleanupForProjectSwitch).toHaveBeenCalledTimes(1);
  });
});
