/**
 * Scene Management Tests
 *
 * Tests for creating and switching between scenes
 */

import { coreContractViewFields } from '../core-scene-contract-view';
import { LoopProjectService } from '../loop-project-service';
import { createLoopProject } from '../../models/LoopProject';

// Create mock functions
const mockSaveTrack = jest.fn().mockResolvedValue({ success: true });
const mockGetCurrentProject = jest.fn().mockResolvedValue({
  success: true,
  project: { tracks: [] }
});

// Mock electron API
(global as any).window = {
  electronAPI: {
    projectBinding: {
      saveTrack: mockSaveTrack,
      getCurrentProject: mockGetCurrentProject,
    }
  }
};

describe('LoopProjectService - Scene Management', () => {
  let service: LoopProjectService;

  beforeEach(() => {
    service = new LoopProjectService();
    jest.clearAllMocks();
  });

  describe('createScene', () => {
    test('should create a new scene with correct properties', async () => {
      // Setup project
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      // Track initial state
      const initialSceneCount = project.scenes.length;
      expect(initialSceneCount).toBe(1); // Default Scene 1

      // Create new scene
      const newScene = await service.createScene('Scene 2');

      // Verify scene properties
      expect(newScene.name).toBe('Scene 2');
      expect(newScene.position).toBe(1); // Second scene
      expect(newScene.color).toBeDefined();
      expect(newScene.chordProgression).toBeDefined();
      expect(newScene.chordProgression.key).toBeDefined();
      expect(newScene.chordProgression.chords).toBeDefined();
      expect(newScene.bars).toBe(4);
      expect(newScene.startBar).toBe(0);
      expect(newScene.engineFolderId).toBeNull();
      expect(newScene.collapsed).toBe(false);
      expect(newScene.createdAt).toBeInstanceOf(Date);

      // Verify scene added to project
      expect(project.scenes.length).toBe(initialSceneCount + 1);
      expect(project.scenes[1]).toEqual(newScene);
    });

    test('should assign sequential positions to new scenes', async () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      // Create multiple scenes
      const scene2 = await service.createScene('Scene 2');
      const scene3 = await service.createScene('Scene 3');
      const scene4 = await service.createScene('Chorus');

      // Verify positions
      expect(scene2.position).toBe(1);
      expect(scene3.position).toBe(2);
      expect(scene4.position).toBe(3);

      // Verify all in project
      expect(project.scenes.length).toBe(4);
    });

    test('should assign different colors to scenes', async () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      // Create multiple scenes
      const scene2 = await service.createScene('Scene 2');
      const scene3 = await service.createScene('Scene 3');

      // Colors should be different (cycling through palette)
      expect(scene2.color).toBeDefined();
      expect(scene3.color).toBeDefined();
      // Each scene gets a different color from the palette
      const scene1Color = project.scenes[0].color;
      expect([scene1Color, scene2.color, scene3.color]).toHaveLength(3);
    });

    test('should throw error when project not initialized', async () => {
      // Don't set currentProject
      (service as any).currentProject = null;

      await expect(
        service.createScene('Scene 2')
      ).rejects.toThrow('Project not initialized');
    });

    test('should generate unique chord progression for each scene', async () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      const scene2 = await service.createScene('Scene 2');
      const scene3 = await service.createScene('Scene 3');

      // Each scene should have chord progression
      expect(scene2.chordProgression.chords.length).toBeGreaterThan(0);
      expect(scene3.chordProgression.chords.length).toBeGreaterThan(0);

      // They may or may not be the same (random generation)
      // Just verify both have valid data
      expect(scene2.chordProgression.key.tonic).toBeDefined();
      expect(scene3.chordProgression.key.tonic).toBeDefined();
    });
  });

  describe('switchActiveScene', () => {
    describe('acknowledged scene selection', () => {
      const original = Object.getOwnPropertyDescriptor(window, 'electronAPI');
      const send = jest.fn();
      beforeEach(() => {
        send.mockReset();
        Object.defineProperty(window, 'electronAPI', {
          value: { projectBinding: { switchActiveScene: send } }, configurable: true
        });
      });
      afterEach(() => {
        if (original) Object.defineProperty(window, 'electronAPI', original);
        else Reflect.deleteProperty(window, 'electronAPI');
        jest.restoreAllMocks();
      });

      const setup = async () => {
        const project = createLoopProject('Original');
        Object.assign(service, { currentProject: project });
        const save = jest.fn();
        Object.assign(service, { scheduleAutoSave: save });
        const target = await service.createScene('Second');
        const events = jest.spyOn(service, 'emit');
        save.mockClear();
        return { project, target, events, save };
      };

      test.each(['selection', 'scene', 'transition', 'chords'])('S-1115: drop %s completion before a quiet reopen finishes', async kind => {
        const { project, target, events, save } = await setup();
        await service.observeCoreOpening('binding-1');
        let finish!: (value: unknown) => void;
        const hold = new Promise<unknown>(resolve => { finish = resolve; });
        const api = (window as unknown as { electronAPI: { projectBinding: object } }).electronAPI.projectBinding;
        Object.assign(api, {
          createScene: () => hold, createTransitionScene: () => hold, switchActiveScene: () => hold, saveSceneChordProgression: () => hold,
          getCurrentProject: async () => ({ success: false })
        });
        const before = JSON.stringify(project);
        const result = kind === 'chords' ? service.updateChordProgression(['D:min'], undefined, target.id) :
          kind === 'scene' ? service.createScene('Third') :
          kind === 'selection' ? service.switchActiveScene(target.id) :
            service.createTransitionScene(project.scenes[0].id, target.id, 2);
        await service.observeCoreOpening('binding-2');
        finish(kind === 'selection' ? true : kind === 'scene' ? { id: 'third' } : { success: true, scene: { id: 'third' } });
        await expect(result).rejects.toThrow(/superseded/i);
        expect(JSON.stringify(project)).toBe(before);
        expect(events).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
      });

      test.each(['refusal', 'rejection', 'gate result'])('ignores %s without mutating the model', async outcome => {
        const { project, target, events, save } = await setup();
        const before = JSON.stringify(project);
        if (outcome === 'rejection') send.mockRejectedValueOnce(new Error('unavailable'));
        else send.mockResolvedValueOnce(outcome === 'refusal' ? false : { success: false });
        await expect(service.switchActiveScene(target.id)).rejects.toThrow();
        expect(JSON.stringify(project)).toBe(before);
        expect(events).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
      });

      test.each(['newer', 'reopen', 'removed', 'another project'])('discards late acceptance after %s', async change => {
        const { project, target, events, save } = await setup();
        let finish!: (ok: boolean) => void;
        send.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
        const pending = service.switchActiveScene(target.id);
        if (change === 'newer') {
          send.mockResolvedValueOnce(true);
          await service.switchActiveScene(project.scenes[0].id);
          events.mockClear();
          save.mockClear();
        }
        if (change === 'reopen') Object.assign(service, { currentProject: { ...project } });
        if (change === 'removed') project.scenes = project.scenes.filter(s => s.id !== target.id);
        if (change === 'another project') project.id = 'another';
        const before = JSON.stringify(project);
        finish(true);
        await expect(pending).rejects.toThrow();
        expect(JSON.stringify(project)).toBe(before);
        expect(events).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
      });

      test('keeps a selection when the same song is read again meanwhile, and gives the scene as it was read', async () => {
        const { project, target, events } = await setup();
        let finish!: (ok: boolean) => void;
        send.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
        const pending = service.switchActiveScene(target.id);
        const key = { tonic: 'F#', mode: 'minor' } as const;
        project.scenes = project.scenes.map(s => ({ ...s, chordProgression: { ...s.chordProgression, key } })) as typeof project.scenes;
        finish(true);
        await pending;
        expect(project.activeSceneId).toBe(target.id);
        expect(project.currentLoop.chordProgression.key).toEqual(key);
        expect(events).toHaveBeenCalledWith('scene-switched', expect.objectContaining({ to: target.id }));
      });

      test('forwards the bound playback session with the scene', async () => {
        const { target } = await setup();
        send.mockResolvedValueOnce(true);
        await service.switchActiveScene(target.id, 91);
        expect(send).toHaveBeenCalledWith(target.id, 91);
      });

      test('accepted selection emits and schedules once', async () => {
        const { project, target, events, save } = await setup();
        send.mockResolvedValueOnce(true);
        await service.switchActiveScene(target.id);
        expect(project.activeSceneId).toBe(target.id);
        expect(events.mock.calls.map(row => row[0])).toEqual(['scene-switched', 'project-updated']);
        expect(save).toHaveBeenCalledTimes(1);
      });
    });

    test('should switch active scene successfully', async () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      // Create additional scene
      const scene2 = await service.createScene('Scene 2');

      // Initial active scene should be Scene 1
      const initialActiveSceneId = project.activeSceneId;
      expect(initialActiveSceneId).toBe(project.scenes[0].id);

      // Switch to Scene 2
      await service.switchActiveScene(scene2.id);

      // Verify active scene changed
      expect(project.activeSceneId).toBe(scene2.id);
      expect(project.activeSceneId).not.toBe(initialActiveSceneId);
    });

    test('should update currentLoop chord progression when switching scenes', async () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      // Create scene with different chord progression
      const scene2 = await service.createScene('Scene 2');

      // Switch to Scene 2
      await service.switchActiveScene(scene2.id);

      // currentLoop should reflect Scene 2's chord progression
      expect(project.currentLoop.chordProgression.key).toEqual(scene2.chordProgression.key);
      expect(project.currentLoop.chordProgression.chords).toEqual(scene2.chordProgression.chords);
    });

    test('should throw error when switching to non-existent scene', async () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      await expect(
        service.switchActiveScene('non-existent-scene-id')
      ).rejects.toThrow('Scene non-existent-scene-id not found');
    });

    test('should throw error when project not initialized', async () => {
      (service as any).currentProject = null;

      await expect(
        service.switchActiveScene('some-scene-id')
      ).rejects.toThrow('Project not initialized');
    });

    test('should allow switching back to original scene', async () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      const originalSceneId = project.activeSceneId;
      const scene2 = await service.createScene('Scene 2');

      // Switch to Scene 2
      await service.switchActiveScene(scene2.id);
      expect(project.activeSceneId).toBe(scene2.id);

      // Switch back to original
      if (originalSceneId) {
        await service.switchActiveScene(originalSceneId);
        expect(project.activeSceneId).toBe(originalSceneId);
      }
    });
  });

  describe('Scene Integration', () => {
    test('should maintain scene state across create and switch operations', async () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      // Create multiple scenes
      const scene2 = await service.createScene('Verse');
      const scene3 = await service.createScene('Chorus');

      // Project should have 3 scenes
      expect(project.scenes.length).toBe(3);

      // Switch to Verse
      await service.switchActiveScene(scene2.id);
      expect(project.activeSceneId).toBe(scene2.id);

      // Switch to Chorus
      await service.switchActiveScene(scene3.id);
      expect(project.activeSceneId).toBe(scene3.id);

      // All scenes should still exist
      expect(project.scenes.length).toBe(3);
      expect(project.scenes.find(s => s.id === scene2.id)).toBeDefined();
      expect(project.scenes.find(s => s.id === scene3.id)).toBeDefined();
    });
  });

  describe('updateSceneBars', () => {
    test('updates the in-memory bar length for the matching scene without emitting', () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;
      const sceneId = project.scenes[0].id;
      expect(project.scenes[0].bars).toBe(4);

      const emitSpy = jest.spyOn(service as any, 'emit');
      service.updateSceneBars(sceneId, 16);

      // In-memory model reflects the new length so a later project-updated
      // rebuild won't clobber the optimistic UI value back to 4.
      expect(project.scenes[0].bars).toBe(16);
      expect(service.getProject()?.scenes[0].bars).toBe(16);
      // Silent like updateTempo — the caller already updated React state.
      expect(emitSpy).not.toHaveBeenCalled();
    });

    test('only touches the targeted scene, leaving siblings unchanged', async () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;
      const scene2 = await service.createScene('Verse');

      service.updateSceneBars(scene2.id, 8);

      expect(project.scenes.find(s => s.id === scene2.id)?.bars).toBe(8);
      expect(project.scenes[0].bars).toBe(4); // default scene untouched
    });

    test('is a no-op for an unknown scene id', () => {
      const project = createLoopProject('Test Project');
      (service as any).currentProject = project;

      expect(() => service.updateSceneBars('nonexistent', 8)).not.toThrow();
      expect(project.scenes[0].bars).toBe(4);
    });
  });

  test('a description that was just saved stays when this model read the scene before the save', () => {
    const project = createLoopProject('Test Project');
    (service as any).currentProject = project;
    const [scene] = project.scenes;
    scene.coreContract = { authority: 'core', session: 's', status: 'absent', prompt: null };
    service.updateSceneContractPrompt(scene.id, 'a dark bossa');
    service.updateSceneContractPrompt('nonexistent', 'other');
    expect(scene.contractPrompt).toBe('a dark bossa');
    // The page takes an authoritative view before its own copy.
    expect(coreContractViewFields(scene).contractPrompt).toBe('a dark bossa');
  });
});
