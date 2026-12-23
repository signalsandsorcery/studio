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

    // Create service instance
    service = new LoopProjectService();
    (service as any).mcpClient = mockMcpClient;
    // #598: the service's no-project placeholder has no scene; these tests run on an open project's shape
    // (a currentLoop plus a scene), as the first reload of a real project gives it.
    (service as any).currentProject = createLoopProject('Loop Workstation Session');

    Object.assign(window, { electronAPI: {
      projectBinding: { saveSceneChordProgression: jest.fn().mockResolvedValue({ success: true }) },
    } });
    // Verify the project has both currentLoop and scenes
    const project = service.getProject();
    expect(project).toBeDefined();
    expect(project!.currentLoop).toBeDefined();
    expect(project!.scenes).toBeDefined();
    expect(project!.scenes.length).toBeGreaterThan(0);
  });

  afterEach(() => {
    Reflect.deleteProperty(window, 'electronAPI');
    jest.restoreAllMocks();
  });

  describe('delayed chord write ownership', () => {
    function fixture() {
      const project = service.getProject()!;
      const scene = project.scenes[0];
      const initial = JSON.stringify(scene.chordProgression);
      const save = jest.fn();
      Object.assign(window.electronAPI.projectBinding, { saveSceneChordProgression: save });
      const update = jest.fn();
      service.on('project-updated', update);
      const auto = jest.spyOn(service as any, 'scheduleAutoSave').mockImplementation(() => {});
      return { project, scene, initial, save, update, auto };
    }

    it.each(['reject', 'failure', 'unspecified'])('keeps the draft out of the model on %s', async mode => {
      const { scene, initial, save, update, auto } = fixture();
      if (mode === 'reject') save.mockRejectedValue(new Error('unavailable'));
      else save.mockResolvedValue(mode === 'failure' ? { success: false, error: 'refused' } : undefined);
      await expect(service.updateChordProgression(['F:maj'], undefined, scene.id)).rejects.toThrow();
      expect(JSON.stringify(scene.chordProgression)).toBe(initial);
      expect(update).not.toHaveBeenCalled();
      expect(auto).not.toHaveBeenCalled();
    });

    it.each(['save', 'tracking'])('stops a late %s after the same project path is reopened', async boundary => {
      const { project, scene, save, update, auto } = fixture();
      let answer!: (v: unknown) => void;
      const delay = new Promise(r => { answer = r; });
      save.mockResolvedValue(boundary === 'save' ? delay : { success: true });
      const tracker = jest.spyOn(service as any, 'trackToMain').mockReturnValue(delay);
      const pending = service.updateChordProgression(['F:maj'], undefined, scene.id);
      await Promise.resolve();
      const replacement = { ...project, scenes: [{ ...scene }] };
      const before = JSON.stringify(replacement);
      (service as any).currentProject = replacement;
      answer({ success: true });
      await expect(pending).rejects.toThrow(/superseded/i);
      expect(JSON.stringify(replacement)).toBe(before);
      expect(update).not.toHaveBeenCalled();
      expect(auto).not.toHaveBeenCalled();
      if (boundary === 'save') expect(tracker).not.toHaveBeenCalled();
    });

    it('keeps a save the store took when the same project is re-read meanwhile', async () => {
      const { project, scene, save, update } = fixture();
      let answer!: (v: unknown) => void;
      save.mockReturnValue(new Promise(r => { answer = r; }));
      const pending = service.updateChordProgression(['F:maj'], undefined, scene.id);
      await Promise.resolve();
      // What a re-read does 500 ms after any edit: the same project, new scene objects with the same ids.
      const reread = { ...scene, chordProgression: { ...scene.chordProgression } };
      project.scenes = [reread];
      answer({ success: true });
      await pending;
      expect(reread.chordProgression.chords).toEqual(['F:maj']);
      expect(update).toHaveBeenCalled();
    });

    it('a contract\u2019s genre goes in the same save as its key and chords, and lands on the re-read scene with them', async () => {
      const { project, scene, save } = fixture();
      let answer!: (v: unknown) => void;
      save.mockReturnValue(new Promise(r => { answer = r; }));
      const pending = service.updateChordProgression(['D:min'], { tonic: 'D', mode: 'minor' }, scene.id, () => true, { genre: 'techno' });
      await Promise.resolve();
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][0]).toMatchObject({ sceneId: scene.id, genre: 'techno', chordProgression: { key: { tonic: 'D', mode: 'minor' } } });
      const reread = { ...scene, chordProgression: { ...scene.chordProgression } };
      project.scenes = [reread];
      answer({ success: true });
      await pending;
      expect(reread).toMatchObject({ genre: 'techno', chordProgression: { chords: ['D:min'], key: { tonic: 'D', mode: 'minor' } } });
    });

    // #683 row 85: one description is one Undo, so its chord save carries the undo step the page named.
    it('a contract\u2019s undo step goes with the save, with or without a genre; a genre it does not name stays', async () => {
      const { scene, save } = fixture();
      scene.genre = 'house';
      save.mockResolvedValue({ success: true });
      await service.updateChordProgression(['D:min'], { tonic: 'D', mode: 'minor' }, scene.id, () => true, { genre: 'techno', undoStep: 'plan:page-1' });
      expect(save.mock.calls[0][0]).toMatchObject({ sceneId: scene.id, genre: 'techno', undoStep: 'plan:page-1' });
      await service.updateChordProgression(['F:maj'], undefined, scene.id, () => true, { undoStep: 'plan:page-2' });
      expect(save.mock.calls[1][0]).toMatchObject({ undoStep: 'plan:page-2' });
      expect('genre' in save.mock.calls[1][0]).toBe(false);
      expect(scene.genre).toBe('techno');
    });

    it('a chord change that is not a contract sends no genre and leaves the scene\u2019s genre', async () => {
      const { scene, save } = fixture();
      scene.genre = 'house';
      save.mockResolvedValue({ success: true });
      await service.updateChordProgression(['F:maj'], undefined, scene.id);
      expect('genre' in save.mock.calls[0][0]).toBe(false);
      expect('undoStep' in save.mock.calls[0][0]).toBe(false);
      expect(scene.genre).toBe('house');
    });

    it('a refused contract save leaves key, chords and genre as they were', async () => {
      const { scene, initial, save } = fixture();
      scene.genre = 'house';
      save.mockResolvedValue({ success: false, error: 'refused' });
      await expect(service.updateChordProgression(['D:min'], { tonic: 'D', mode: 'minor' }, scene.id, () => true, { genre: 'techno' })).rejects.toThrow('refused');
      expect(JSON.stringify(scene.chordProgression)).toBe(initial);
      expect(scene.genre).toBe('house');
    });

    it('another opening observed during the save supersedes it, although the project and scene objects are the same', async () => {
      const { scene, initial, save, update, auto } = fixture();
      let answer!: (v: unknown) => void;
      save.mockReturnValue(new Promise(r => { answer = r; }));
      const pending = service.updateChordProgression(['F:maj'], undefined, scene.id);
      await Promise.resolve();
      // What a reopen of the same path is to the service: the opening it observes changes; the re-read that follows
      // fills the same project object.
      (service as any).observedOpening = 'the-next-opening';
      answer({ success: true });
      await expect(pending).rejects.toThrow(/superseded/i);
      expect(JSON.stringify(scene.chordProgression)).toBe(initial);
      expect(update).not.toHaveBeenCalled();
      expect(auto).not.toHaveBeenCalled();
    });

    it('still stops a late save when the scene is gone or another project took the place', async () => {
      for (const change of ['removed', 'other project'] as const) {
        const { project, scene, save, update } = fixture();
        let answer!: (v: unknown) => void;
        save.mockReturnValue(new Promise(r => { answer = r; }));
        const pending = service.updateChordProgression(['F:maj'], undefined, scene.id);
        await Promise.resolve();
        const other = { ...scene, chordProgression: { ...scene.chordProgression, chords: ['A:min'] } };
        if (change === 'removed') project.scenes = [{ ...other, id: 'another-scene' }];
        else { project.id = 'another-project'; project.scenes = [other]; }
        answer({ success: true });
        await expect(pending).rejects.toThrow(/superseded/i);
        expect(project.scenes[0].chordProgression.chords).toEqual(['A:min']);
        expect(update).not.toHaveBeenCalled();
      }
    });

    it('does not fall back to a different scene when the explicit target was removed', async () => {
      const { project, save, auto } = fixture();
      const before = JSON.stringify(project);
      await expect(service.updateChordProgression(['F:maj'], undefined, 'missing')).rejects.toThrow(/scene/);
      expect(JSON.stringify(project)).toBe(before);
      expect(save).not.toHaveBeenCalled();
      expect(auto).not.toHaveBeenCalled();
    });

    it('does not restore an older edit over a confirmed newer one', async () => {
      const { scene, save } = fixture();
      let resolve!: (v: unknown) => void;
      save.mockImplementationOnce(() => new Promise(r => { resolve = r; })).mockResolvedValue({ success: true });
      const prior = service.updateChordProgression(['F:maj'], undefined, scene.id);
      await service.updateChordProgression(['G:maj'], undefined, scene.id);
      resolve({ success: true });
      await expect(prior).rejects.toThrow(/superseded/i);
      expect(scene.chordProgression.chords).toEqual(['G:maj']);
    });
  });

  describe('updateChordProgression - Synchronization', () => {
    it('saves the chords it was not asked to change as they are, also when the document handed them over as objects', async () => {
      const scene = service.getProject()!.scenes[0];
      const save = jest.fn().mockResolvedValue({ success: true });
      Object.assign(window.electronAPI.projectBinding, { saveSceneChordProgression: save });
      // As adopted on a reload after an agent wrote 'Em - G': the document's slots, in the tool's spelling.
      const adopted = [{ root: 'E', quality: 'm', position: 0 }, { root: 'G', quality: '', position: 1 }, { root: 'D', quality: 'maj', position: 2 }];
      // The musician picks another chord for the last slot only.
      const edited = [adopted[0], adopted[1], 'A:min'] as unknown as ChordSymbol[];
      await service.updateChordProgression(edited, undefined, scene.id);
      const sent = (save.mock.calls[0][0] as { chordProgression: { chords: Array<{ root: string; quality: string }> } }).chordProgression.chords;
      expect(sent.map(({ root, quality }) => `${root}:${quality || 'maj'}`)).toEqual(['E:m', 'G:maj', 'A:min']);
    });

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
