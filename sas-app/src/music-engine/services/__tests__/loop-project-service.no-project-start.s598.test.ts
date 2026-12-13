/**
 * #598: start-up with no project open is a quiet empty state.
 *
 * The workstation's placeholder project used to carry a made-up "Scene 1". The deck followed it as the active
 * scene, so every generator panel loaded tracks for a scene no project holds (the plugin host answered
 * LegacyDatabaseRetiredError / "No project bound" with no project open) and the initial track load toasted
 * "Audio tracks did not load". The placeholder now has no scene until a real project's scenes arrive.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { LoopProjectService, unboundLoopProject } from '../loop-project-service';

describe('#598 no-project start-up', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      projectBinding: {
        getCurrentProject: jest.fn(async () => ({ success: false, message: 'No project currently bound' })),
      },
      system: { getTransportState: jest.fn(async () => null) },
    };
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('the unbound placeholder has no scene and no active scene', () => {
    const p = unboundLoopProject('Loop Workstation Session');
    expect(p.scenes).toEqual([]);
    expect(p.activeSceneId).toBeNull();
    expect(p.name).toBe('Loop Workstation Session');
  });

  it('a fresh service (no project open) offers no scene for the deck or the panels to follow', async () => {
    const svc = new LoopProjectService();
    await jest.advanceTimersByTimeAsync(4100); // the immediate init cycle + two 2 s poll ticks
    const project = svc.getProject();
    expect(project?.scenes).toEqual([]);
    expect(project?.activeSceneId).toBeNull();
  });

  it('clearProject returns to the scene-less placeholder', () => {
    const svc = new LoopProjectService();
    svc.clearProject();
    expect(svc.getProject()?.scenes).toEqual([]);
    expect(svc.getProject()?.activeSceneId).toBeNull();
  });
});
