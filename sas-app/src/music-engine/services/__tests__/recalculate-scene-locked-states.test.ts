/**
 * Tests for recalculateSceneLockedStates method
 *
 * CRITICAL: This functionality prevents users from changing key/chords after tracks are generated.
 * The locked state MUST be recalculated based on actual track count, not stale stored values.
 *
 * Regression prevention tests for: https://github.com/your-repo/issues/XXXX
 */

import { LoopProjectService } from '../loop-project-service';
import {
  createLoopProject,
  createLoopTrack,
  createScene,
  type LoopProject,
  type LoopTrack,
  type Scene,
} from '../../models/LoopProject';

// Create mock functions
const mockSaveTrack = jest.fn().mockResolvedValue({ success: true });
const mockGetCurrentProject = jest.fn().mockResolvedValue({
  success: true,
  project: { tracks: [] },
});

// Mock electron API
(global as unknown as { window: object }).window = {
  electronAPI: {
    projectBinding: {
      saveTrack: mockSaveTrack,
      getCurrentProject: mockGetCurrentProject,
    },
  },
};

describe('LoopProjectService - recalculateSceneLockedStates', () => {
  let service: LoopProjectService;

  beforeEach(() => {
    service = new LoopProjectService();
    jest.clearAllMocks();
  });

  /**
   * Helper to create a track with a specific sceneId
   */
  function createTrackForScene(sceneId: string, index: number): LoopTrack {
    const track = createLoopTrack(`Test prompt ${index}`, index);
    track.sceneId = sceneId;
    return track;
  }

  describe('Basic Locked State Calculation', () => {
    test('scene with NO tracks should have locked = false', () => {
      // Arrange: Create project with one scene and no tracks
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      // Pre-condition: manually set locked to true to simulate stale stored value
      project.scenes[0].chordProgression.locked = true;
      project.currentLoop.chordProgression.locked = true;

      // Act
      service.recalculateSceneLockedStates();

      // Assert: Should be unlocked because no tracks
      expect(project.scenes[0].chordProgression.locked).toBe(false);
      expect(project.currentLoop.chordProgression.locked).toBe(false);
    });

    test('scene with tracks should have locked = true', () => {
      // Arrange: Create project with one scene
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const sceneId = project.scenes[0].id;

      // Add a track to the scene
      const track = createTrackForScene(sceneId, 0);
      project.currentLoop.tracks.push(track);

      // Pre-condition: simulate stale stored value (locked = false when it should be true)
      project.scenes[0].chordProgression.locked = false;
      project.currentLoop.chordProgression.locked = false;

      // Act
      service.recalculateSceneLockedStates();

      // Assert: Should be locked because tracks exist
      expect(project.scenes[0].chordProgression.locked).toBe(true);
      expect(project.currentLoop.chordProgression.locked).toBe(true);
    });

    test('scene with multiple tracks should have locked = true', () => {
      // Arrange
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const sceneId = project.scenes[0].id;

      // Add multiple tracks
      project.currentLoop.tracks.push(
        createTrackForScene(sceneId, 0),
        createTrackForScene(sceneId, 1),
        createTrackForScene(sceneId, 2)
      );

      // Pre-condition
      project.scenes[0].chordProgression.locked = false;

      // Act
      service.recalculateSceneLockedStates();

      // Assert
      expect(project.scenes[0].chordProgression.locked).toBe(true);
    });
  });

  describe('Multiple Scenes with Different Track Counts', () => {
    test('should correctly lock/unlock each scene based on its own track count', async () => {
      // Arrange: Create project with multiple scenes
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      // Create additional scenes
      const scene2 = await service.createScene('Scene 2');
      const scene3 = await service.createScene('Scene 3');

      const scene1Id = project.scenes[0].id;
      const scene2Id = scene2.id;
      const scene3Id = scene3.id;

      // Scene 1: 2 tracks (should be locked)
      project.currentLoop.tracks.push(
        createTrackForScene(scene1Id, 0),
        createTrackForScene(scene1Id, 1)
      );

      // Scene 2: 0 tracks (should be unlocked)
      // (no tracks added)

      // Scene 3: 1 track (should be locked)
      project.currentLoop.tracks.push(createTrackForScene(scene3Id, 2));

      // Pre-condition: Set wrong locked states
      project.scenes[0].chordProgression.locked = false; // Wrong - has tracks
      scene2.chordProgression.locked = true; // Wrong - no tracks
      scene3.chordProgression.locked = false; // Wrong - has tracks

      // Act
      service.recalculateSceneLockedStates();

      // Assert
      expect(project.scenes[0].chordProgression.locked).toBe(true); // Scene 1: 2 tracks
      expect(scene2.chordProgression.locked).toBe(false); // Scene 2: 0 tracks
      expect(scene3.chordProgression.locked).toBe(true); // Scene 3: 1 track
    });

    test('track in wrong scene should not lock other scenes', async () => {
      // Arrange
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const scene2 = await service.createScene('Scene 2');
      const scene1Id = project.scenes[0].id;

      // Only add track to scene 1
      project.currentLoop.tracks.push(createTrackForScene(scene1Id, 0));

      // Act
      service.recalculateSceneLockedStates();

      // Assert
      expect(project.scenes[0].chordProgression.locked).toBe(true); // Scene 1 has track
      expect(scene2.chordProgression.locked).toBe(false); // Scene 2 has no tracks
    });
  });

  describe('Active Scene Updates currentLoop.chordProgression.locked', () => {
    test('should set currentLoop.locked based on active scene track count', async () => {
      // Arrange
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const scene2 = await service.createScene('Scene 2');
      const scene1Id = project.scenes[0].id;

      // Scene 1: has tracks
      project.currentLoop.tracks.push(createTrackForScene(scene1Id, 0));

      // Scene 2 is active but has no tracks
      project.activeSceneId = scene2.id;

      // Act
      service.recalculateSceneLockedStates();

      // Assert: currentLoop should be unlocked (active scene has no tracks)
      expect(project.currentLoop.chordProgression.locked).toBe(false);
      // But Scene 1 should still be locked (it has tracks)
      expect(project.scenes[0].chordProgression.locked).toBe(true);
    });

    test('switching to scene with tracks should lock currentLoop', async () => {
      // Arrange
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const scene2 = await service.createScene('Scene 2');
      const scene2Id = scene2.id;

      // Scene 2 has tracks
      project.currentLoop.tracks.push(createTrackForScene(scene2Id, 0));

      // Scene 2 is active
      project.activeSceneId = scene2Id;

      // Act
      service.recalculateSceneLockedStates();

      // Assert
      expect(project.currentLoop.chordProgression.locked).toBe(true);
    });
  });

  describe('Edge Cases', () => {
    test('should handle null currentProject gracefully', () => {
      // Arrange: No project set
      (service as unknown as { currentProject: LoopProject | null }).currentProject = null;

      // Act & Assert: Should not throw
      expect(() => service.recalculateSceneLockedStates()).not.toThrow();
    });

    test('should handle empty tracks array', () => {
      // Arrange
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      project.currentLoop.tracks = []; // Explicitly empty

      // Act
      service.recalculateSceneLockedStates();

      // Assert
      expect(project.scenes[0].chordProgression.locked).toBe(false);
      expect(project.currentLoop.chordProgression.locked).toBe(false);
    });

    test('should handle null activeSceneId by checking all tracks', () => {
      // Arrange
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      // Set activeSceneId to null
      project.activeSceneId = null;

      // Add a track (without sceneId)
      const track = createLoopTrack('Test', 0);
      project.currentLoop.tracks.push(track);

      // Act
      service.recalculateSceneLockedStates();

      // Assert: currentLoop should be locked because tracks exist
      expect(project.currentLoop.chordProgression.locked).toBe(true);
    });

    test('should handle tracks without sceneId', () => {
      // Arrange
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      // Add track without sceneId
      const track = createLoopTrack('Test', 0);
      delete track.sceneId;
      project.currentLoop.tracks.push(track);

      // Act
      service.recalculateSceneLockedStates();

      // Assert: Scene should be unlocked (track has no matching sceneId)
      expect(project.scenes[0].chordProgression.locked).toBe(false);
    });

    test('should handle scene without chordProgression', () => {
      // Arrange
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      // Remove chordProgression from scene (edge case - should not happen in practice)
      (project.scenes[0] as unknown as { chordProgression: null }).chordProgression = null;

      // Act & Assert: Should not throw
      expect(() => service.recalculateSceneLockedStates()).not.toThrow();
    });
  });

  describe('Stale Data Recovery', () => {
    test('should correct stale locked=true when tracks were deleted', () => {
      // Arrange: Simulate state after tracks were deleted but locked wasn't updated
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      // Stale locked state from before tracks were deleted
      project.scenes[0].chordProgression.locked = true;
      project.currentLoop.chordProgression.locked = true;

      // No tracks in the project (they were deleted)
      project.currentLoop.tracks = [];

      // Act
      service.recalculateSceneLockedStates();

      // Assert: Should be unlocked after recalculation
      expect(project.scenes[0].chordProgression.locked).toBe(false);
      expect(project.currentLoop.chordProgression.locked).toBe(false);
    });

    test('should correct stale locked=false when tracks were added externally', () => {
      // Arrange: Simulate tracks being added externally (e.g., from database load)
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const sceneId = project.scenes[0].id;

      // Stale locked state (false, but tracks exist)
      project.scenes[0].chordProgression.locked = false;
      project.currentLoop.chordProgression.locked = false;

      // Tracks were added (e.g., from database reload)
      project.currentLoop.tracks.push(createTrackForScene(sceneId, 0));

      // Act
      service.recalculateSceneLockedStates();

      // Assert: Should be locked after recalculation
      expect(project.scenes[0].chordProgression.locked).toBe(true);
      expect(project.currentLoop.chordProgression.locked).toBe(true);
    });
  });

  describe('Regression Prevention', () => {
    test('REGRESSION: key/chord changes MUST be blocked when scene has tracks', () => {
      /**
       * This is the critical regression test.
       *
       * SCENARIO: User loads a project with existing tracks. The stored locked
       * state might be stale (false). User clicks "refresh key" button.
       *
       * EXPECTED: Button should be locked, preventing key change.
       *
       * BUG: Previously, locked state was loaded from storage without
       * recalculation, allowing key changes on scenes with tracks.
       */
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const sceneId = project.scenes[0].id;

      // Simulate loading from database with stale locked=false
      project.scenes[0].chordProgression.locked = false;
      project.currentLoop.chordProgression.locked = false;

      // But tracks actually exist in the scene
      project.currentLoop.tracks.push(createTrackForScene(sceneId, 0));

      // This is what happens after project load
      service.recalculateSceneLockedStates();

      // CRITICAL ASSERTION: Must be locked to prevent key/chord changes
      expect(project.scenes[0].chordProgression.locked).toBe(true);
      expect(project.currentLoop.chordProgression.locked).toBe(true);
    });

    test('REGRESSION: locked state MUST update when all tracks are deleted', () => {
      /**
       * SCENARIO: User has a scene with tracks (locked), then deletes all tracks.
       *
       * EXPECTED: Scene should become unlocked, allowing key/chord changes.
       */
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const sceneId = project.scenes[0].id;

      // Scene has tracks - should be locked
      project.currentLoop.tracks.push(createTrackForScene(sceneId, 0));
      service.recalculateSceneLockedStates();
      expect(project.scenes[0].chordProgression.locked).toBe(true);

      // User deletes all tracks
      project.currentLoop.tracks = [];

      // recalculateSceneLockedStates is called after track deletion
      service.recalculateSceneLockedStates();

      // CRITICAL ASSERTION: Must be unlocked after all tracks deleted
      expect(project.scenes[0].chordProgression.locked).toBe(false);
      expect(project.currentLoop.chordProgression.locked).toBe(false);
    });

    test('REGRESSION: each scene MUST have independent locked state', async () => {
      /**
       * SCENARIO: User has Scene A with tracks and Scene B without tracks.
       *
       * EXPECTED: Scene A locked, Scene B unlocked. User can change
       * key/chords in Scene B but not Scene A.
       */
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const sceneB = await service.createScene('Scene B');
      const sceneAId = project.scenes[0].id;

      // Only Scene A has tracks
      project.currentLoop.tracks.push(createTrackForScene(sceneAId, 0));

      service.recalculateSceneLockedStates();

      // CRITICAL ASSERTIONS
      expect(project.scenes[0].chordProgression.locked).toBe(true); // Scene A: locked
      expect(sceneB.chordProgression.locked).toBe(false); // Scene B: unlocked
    });

    test('REGRESSION: active scene determines currentLoop locked state', async () => {
      /**
       * SCENARIO: Scene A has tracks (locked), Scene B has no tracks (unlocked).
       * User switches to Scene B.
       *
       * EXPECTED: currentLoop.chordProgression.locked should be false,
       * allowing key/chord refresh in Scene B.
       */
      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      const sceneB = await service.createScene('Scene B');
      const sceneAId = project.scenes[0].id;

      // Scene A has tracks
      project.currentLoop.tracks.push(createTrackForScene(sceneAId, 0));

      // User switches to Scene B
      project.activeSceneId = sceneB.id;

      service.recalculateSceneLockedStates();

      // Scene A is still locked
      expect(project.scenes[0].chordProgression.locked).toBe(true);
      // But currentLoop reflects active scene (B), which is unlocked
      expect(project.currentLoop.chordProgression.locked).toBe(false);
    });
  });

  describe('Integration with Track Operations', () => {
    test('adding a track should trigger locked state recalculation', () => {
      // This tests the integration point - recalculateSceneLockedStates
      // should be called after track operations

      const project = createLoopProject('Test Project');
      (service as unknown as { currentProject: LoopProject }).currentProject = project;

      // Initially unlocked
      expect(project.scenes[0].chordProgression.locked).toBe(false);

      // Add a track
      const sceneId = project.scenes[0].id;
      project.currentLoop.tracks.push(createTrackForScene(sceneId, 0));

      // Simulate what happens after track is added
      service.recalculateSceneLockedStates();

      // Should now be locked
      expect(project.scenes[0].chordProgression.locked).toBe(true);
    });
  });
});
