/**
 * Regression tests for chord progression synchronization bug
 *
 * BUG CONTEXT:
 * The UI reads chord progression from `project.scenes[active].chordProgression`
 * but the service was only updating `project.currentLoop.chordProgression`.
 * This caused the shuffle key/chord buttons to work in the backend but not
 * update the UI.
 *
 * THESE TESTS PREVENT:
 * - updateChordProgression() only updating currentLoop but not scenes
 * - UI showing stale chord data after shuffle buttons are clicked
 * - Desynchronization between currentLoop and scenes during migration period
 */

import { LoopProjectService } from '../loop-project-service';
import { createLoopProject } from '../../models/LoopProject';
import type { ChordSymbol, Key } from '../../models/LoopProject';

describe('LoopProjectService - Chord Progression Sync (Regression)', () => {
  let service: LoopProjectService;
  let mockMcpClient: any;

  beforeEach(() => {
    // Mock MCP client
    mockMcpClient = {
      callTool: jest.fn().mockResolvedValue({ success: true }),
      on: jest.fn(),
      off: jest.fn(),
      isConnected: jest.fn().mockReturnValue(true)
    };

    // Mock window.electronAPI
    (global as any).window = {
      electronAPI: {
        mcp: mockMcpClient,
        database: {
          saveProject: jest.fn().mockResolvedValue({ success: true }),
          loadProject: jest.fn().mockResolvedValue({ success: false })
        },
        projectBinding: {
          syncTracks: jest.fn().mockResolvedValue({ success: true }),
          saveTrack: jest.fn().mockResolvedValue({ success: true })
        },
        on: jest.fn(),
        off: jest.fn()
      }
    };

    // Create service instance
    service = new LoopProjectService();
    (service as any).mcpClient = mockMcpClient;
    // #598: the service's no-project placeholder has no scene; these tests run on an open project's shape
    // (a currentLoop plus a scene), as the first reload of a real project gives it.
    (service as any).currentProject = createLoopProject('Loop Workstation Session');

    // Verify the project has both currentLoop and scenes
    const project = service.getProject();
    expect(project).toBeDefined();
    expect(project!.currentLoop).toBeDefined();
    expect(project!.scenes).toBeDefined();
    expect(project!.scenes.length).toBeGreaterThan(0);
  });

  afterEach(() => {
    delete (global as any).window;
  });

  describe('updateChordProgression - Synchronization', () => {
    test('should update BOTH currentLoop and active scene when updating chords', async () => {
      const project = service.getProject()!;

      // Get initial state
      const initialChords = [...project.currentLoop.chordProgression.chords];
      const activeScene = project.scenes.find(s => s.id === project.activeSceneId) || project.scenes[0];
      const initialSceneChords = [...activeScene.chordProgression.chords];

      // Verify they start in sync
      expect(initialChords).toEqual(initialSceneChords);

      // Update with new chords
      const newChords: ChordSymbol[] = [
        'Db:maj', 'Db:maj', 'Db:maj', 'Db:maj',
        'Bb:min', 'Bb:min', 'Bb:min', 'Bb:min',
        'Gb:maj', 'Gb:maj', 'Gb:maj', 'Gb:maj',
        'Ab:maj', 'Ab:maj', 'Ab:maj', 'Ab:maj'
      ];

      await service.updateChordProgression(newChords, undefined);

      // Get updated project state
      const updatedProject = service.getProject()!;
      const updatedScene = updatedProject.scenes.find(s => s.id === updatedProject.activeSceneId) || updatedProject.scenes[0];

      // CRITICAL: Both currentLoop and scene must be updated
      expect(updatedProject.currentLoop.chordProgression.chords).toEqual(newChords);
      expect(updatedScene.chordProgression.chords).toEqual(newChords);

      // They must be in sync
      expect(updatedProject.currentLoop.chordProgression.chords).toEqual(
        updatedScene.chordProgression.chords
      );
    });

    test('should update BOTH currentLoop and active scene when updating key', async () => {
      const project = service.getProject()!;

      // Get initial state
      const initialKey = { ...project.currentLoop.chordProgression.key };
      const activeScene = project.scenes.find(s => s.id === project.activeSceneId) || project.scenes[0];
      const initialSceneKey = { ...activeScene.chordProgression.key };

      // Verify they start in sync
      expect(initialKey).toEqual(initialSceneKey);

      // Update with new key
      const newKey: Key = { tonic: 'Eb', mode: 'major' };

      await service.updateChordProgression(undefined, newKey);

      // Get updated project state
      const updatedProject = service.getProject()!;
      const updatedScene = updatedProject.scenes.find(s => s.id === updatedProject.activeSceneId) || updatedProject.scenes[0];

      // CRITICAL: Both currentLoop and scene must be updated
      expect(updatedProject.currentLoop.chordProgression.key).toEqual(newKey);
      expect(updatedScene.chordProgression.key).toEqual(newKey);

      // They must be in sync
      expect(updatedProject.currentLoop.chordProgression.key).toEqual(
        updatedScene.chordProgression.key
      );
    });

    test('should update BOTH chords and key in currentLoop and scene simultaneously', async () => {
      const newChords: ChordSymbol[] = [
        'F:maj', 'F:maj', 'F:maj', 'F:maj',
        'D:min', 'D:min', 'D:min', 'D:min',
        'Bb:maj', 'Bb:maj', 'Bb:maj', 'Bb:maj',
        'C:7', 'C:7', 'C:7', 'C:7'
      ];
      const newKey: Key = { tonic: 'F', mode: 'major' };

      await service.updateChordProgression(newChords, newKey);

      const updatedProject = service.getProject()!;
      const updatedScene = updatedProject.scenes.find(s => s.id === updatedProject.activeSceneId) || updatedProject.scenes[0];

      // Verify currentLoop updated
      expect(updatedProject.currentLoop.chordProgression.chords).toEqual(newChords);
      expect(updatedProject.currentLoop.chordProgression.key).toEqual(newKey);

      // Verify scene updated
      expect(updatedScene.chordProgression.chords).toEqual(newChords);
      expect(updatedScene.chordProgression.key).toEqual(newKey);

      // Verify perfect sync
      expect(updatedProject.currentLoop.chordProgression).toMatchObject({
        chords: updatedScene.chordProgression.chords,
        key: updatedScene.chordProgression.key
      });
    });

    test('should regenerate seed in both currentLoop and scene', async () => {
      const project = service.getProject()!;
      const activeScene = project.scenes.find(s => s.id === project.activeSceneId) || project.scenes[0];

      // Capture original seeds
      const originalCurrentLoopSeed = project.currentLoop.chordProgression.seed;
      const originalSceneSeed = activeScene.chordProgression.seed;

      // Update progression
      const newChords: ChordSymbol[] = [
        'G:maj', 'G:maj', 'G:maj', 'G:maj',
        'E:min', 'E:min', 'E:min', 'E:min',
        'C:maj', 'C:maj', 'C:maj', 'C:maj',
        'D:7', 'D:7', 'D:7', 'D:7'
      ];

      await service.updateChordProgression(newChords, undefined);

      const updatedProject = service.getProject()!;
      const updatedScene = updatedProject.scenes.find(s => s.id === updatedProject.activeSceneId) || updatedProject.scenes[0];

      // Seeds should be regenerated (and therefore different from originals)
      expect(updatedProject.currentLoop.chordProgression.seed).not.toBe(originalCurrentLoopSeed);
      expect(updatedScene.chordProgression.seed).not.toBe(originalSceneSeed);

      // Seeds should be defined
      expect(updatedProject.currentLoop.chordProgression.seed).toBeDefined();
      expect(updatedScene.chordProgression.seed).toBeDefined();
    });

    test('should update first scene if no active scene ID is set', async () => {
      // Clear active scene ID
      (service as any).currentProject.activeSceneId = null;

      const newChords: ChordSymbol[] = [
        'A:min', 'A:min', 'A:min', 'A:min',
        'F:maj', 'F:maj', 'F:maj', 'F:maj',
        'C:maj', 'C:maj', 'C:maj', 'C:maj',
        'G:maj', 'G:maj', 'G:maj', 'G:maj'
      ];

      await service.updateChordProgression(newChords, undefined);

      const updatedProject = service.getProject()!;
      const firstScene = updatedProject.scenes[0];

      // Should update first scene as fallback
      expect(firstScene.chordProgression.chords).toEqual(newChords);
      expect(updatedProject.currentLoop.chordProgression.chords).toEqual(newChords);
    });

    test('should not crash if scenes array is empty', async () => {
      // Edge case: Someone manually corrupted the project
      (service as any).currentProject.scenes = [];

      const newChords: ChordSymbol[] = [
        'C:maj', 'C:maj', 'C:maj', 'C:maj',
        'A:min', 'A:min', 'A:min', 'A:min',
        'F:maj', 'F:maj', 'F:maj', 'F:maj',
        'G:maj', 'G:maj', 'G:maj', 'G:maj'
      ];

      // Should not throw
      await expect(service.updateChordProgression(newChords, undefined)).resolves.not.toThrow();

      // Should still update currentLoop
      const updatedProject = service.getProject()!;
      expect(updatedProject.currentLoop.chordProgression.chords).toEqual(newChords);
    });
  });

  describe('Event Emission', () => {
    test('should emit project-updated event with synced chord progression', async () => {
      let capturedProject: any = null;

      // Listen for project-updated event
      service.on('project-updated', (project) => {
        capturedProject = project;
      });

      const newChords: ChordSymbol[] = [
        'D:maj', 'D:maj', 'D:maj', 'D:maj',
        'B:min', 'B:min', 'B:min', 'B:min',
        'G:maj', 'G:maj', 'G:maj', 'G:maj',
        'A:7', 'A:7', 'A:7', 'A:7'
      ];

      await service.updateChordProgression(newChords, undefined);

      // Verify event was emitted
      expect(capturedProject).toBeDefined();
      expect(capturedProject.currentLoop.chordProgression.chords).toEqual(newChords);

      // Verify scene is in sync in the emitted project
      const activeScene = capturedProject.scenes.find((s: any) => s.id === capturedProject.activeSceneId) || capturedProject.scenes[0];
      expect(activeScene.chordProgression.chords).toEqual(newChords);
    });
  });

  describe('Integration with UI rendering', () => {
    test('simulates UI getActiveScene() pattern and verifies chord data matches', async () => {
      // This test simulates how the UI reads chord progression:
      // const activeScene = project.scenes.find(s => s.id === project.activeSceneId);
      // const progression = activeScene?.chordProgression;

      const newKey: Key = { tonic: 'Bb', mode: 'major' };
      const newChords: ChordSymbol[] = [
        'Bb:maj', 'Bb:maj', 'Bb:maj', 'Bb:maj',
        'G:min', 'G:min', 'G:min', 'G:min',
        'Eb:maj', 'Eb:maj', 'Eb:maj', 'Eb:maj',
        'F:7', 'F:7', 'F:7', 'F:7'
      ];

      await service.updateChordProgression(newChords, newKey);

      const project = service.getProject()!;

      // Simulate UI's getActiveScene()
      const activeScene = project.scenes.find(s => s.id === project.activeSceneId) || project.scenes[0];
      const uiProgression = activeScene.chordProgression;

      // UI should see the updated chords and key
      expect(uiProgression.chords).toEqual(newChords);
      expect(uiProgression.key).toEqual(newKey);

      // UI data should exactly match backend data
      expect(uiProgression.chords).toEqual(project.currentLoop.chordProgression.chords);
      expect(uiProgression.key).toEqual(project.currentLoop.chordProgression.key);
    });

    test('verifies UI would see updates after multiple shuffle operations', async () => {
      // Simulate clicking shuffle key button multiple times
      for (let i = 0; i < 3; i++) {
        const keys: Key[] = [
          { tonic: 'C', mode: 'major' },
          { tonic: 'G', mode: 'major' },
          { tonic: 'D', mode: 'minor' }
        ];

        await service.updateChordProgression(undefined, keys[i]);

        const project = service.getProject()!;
        const activeScene = project.scenes.find(s => s.id === project.activeSceneId) || project.scenes[0];

        // After each shuffle, UI should see the new key
        expect(activeScene.chordProgression.key).toEqual(keys[i]);
        expect(project.currentLoop.chordProgression.key).toEqual(keys[i]);
      }
    });
  });
});
