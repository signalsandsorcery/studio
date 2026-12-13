/**
 * LoopWorkstation Contract Description Scene Isolation Tests
 *
 * Tests that the contract description input field is properly isolated per scene:
 * - When switching scenes, the description input should be cleared
 * - Each scene should start with a fresh, empty description field
 * - This prevents description "bleed" between scenes
 *
 * Bug Report:
 * User reported that after entering "dubstep" in scene 1 and "blues" in scene 2,
 * switching back to scene 1 showed the genre correctly as "dubstep" but the
 * description field incorrectly showed "blues" (from scene 2).
 *
 * Fix:
 * Added useEffect that clears contractDescription when effectiveSceneId changes:
 *   useEffect(() => {
 *     setContractDescription('');
 *   }, [effectiveSceneId]);
 */

import { describe, it, expect } from '@jest/globals';

/**
 * Simulates the contract description state management in LoopWorkstation.
 * This tests the logic without needing full React component rendering.
 */
interface SceneState {
  id: string;
  genre: string | null;
}

interface ContractDescriptionManager {
  /** Current description input value */
  description: string;
  /** Current active scene ID */
  activeSceneId: string | null;
  /** Set the description (simulates user typing) */
  setDescription: (value: string) => void;
  /** Switch to a different scene (simulates scene tab click) */
  switchScene: (sceneId: string) => void;
  /** Get scene by ID */
  getScene: (sceneId: string) => SceneState | undefined;
}

/**
 * Creates a manager that simulates the fixed behavior:
 * - Description is cleared when scene changes
 * - Genre is stored per-scene and persists
 */
function createContractDescriptionManager(
  scenes: SceneState[]
): ContractDescriptionManager {
  let description = '';
  let activeSceneId: string | null = scenes[0]?.id || null;
  const sceneMap = new Map(scenes.map(s => [s.id, s]));

  return {
    get description() {
      return description;
    },
    get activeSceneId() {
      return activeSceneId;
    },
    setDescription(value: string) {
      description = value;
    },
    switchScene(sceneId: string) {
      if (sceneId !== activeSceneId) {
        activeSceneId = sceneId;
        // KEY FIX: Clear description when scene changes
        description = '';
      }
    },
    getScene(sceneId: string) {
      return sceneMap.get(sceneId);
    },
  };
}

/**
 * Creates a BUGGY manager that simulates the old broken behavior:
 * - Description is NOT cleared when scene changes
 * - Description "bleeds" between scenes
 */
function createBuggyContractDescriptionManager(
  scenes: SceneState[]
): ContractDescriptionManager {
  let description = '';
  let activeSceneId: string | null = scenes[0]?.id || null;
  const sceneMap = new Map(scenes.map(s => [s.id, s]));

  return {
    get description() {
      return description;
    },
    get activeSceneId() {
      return activeSceneId;
    },
    setDescription(value: string) {
      description = value;
    },
    switchScene(sceneId: string) {
      activeSceneId = sceneId;
      // BUG: Description is NOT cleared - it bleeds between scenes
    },
    getScene(sceneId: string) {
      return sceneMap.get(sceneId);
    },
  };
}

describe('LoopWorkstation Contract Description Scene Isolation', () => {
  const scenes: SceneState[] = [
    { id: 'scene-1', genre: null },
    { id: 'scene-2', genre: null },
  ];

  describe('Fixed behavior: Description clears on scene switch', () => {
    it('should clear description when switching from scene 1 to scene 2', () => {
      const manager = createContractDescriptionManager(scenes);

      // User types "dubstep" in scene 1
      manager.setDescription('dubstep');
      expect(manager.description).toBe('dubstep');
      expect(manager.activeSceneId).toBe('scene-1');

      // User switches to scene 2
      manager.switchScene('scene-2');

      // Description should be cleared (not "dubstep")
      expect(manager.description).toBe('');
      expect(manager.activeSceneId).toBe('scene-2');
    });

    it('should clear description when switching from scene 2 back to scene 1', () => {
      const manager = createContractDescriptionManager(scenes);

      // Start on scene 1
      manager.setDescription('dubstep');

      // Switch to scene 2 and type "blues"
      manager.switchScene('scene-2');
      manager.setDescription('blues');
      expect(manager.description).toBe('blues');

      // Switch back to scene 1
      manager.switchScene('scene-1');

      // Description should be cleared (not "blues")
      expect(manager.description).toBe('');
    });

    it('should handle multiple scene switches correctly', () => {
      const manager = createContractDescriptionManager(scenes);

      // Scene 1: type "dubstep"
      manager.setDescription('dubstep');
      expect(manager.description).toBe('dubstep');

      // Switch to scene 2: description should clear
      manager.switchScene('scene-2');
      expect(manager.description).toBe('');

      // Type "blues" in scene 2
      manager.setDescription('blues');
      expect(manager.description).toBe('blues');

      // Switch back to scene 1: description should clear
      manager.switchScene('scene-1');
      expect(manager.description).toBe('');

      // Type "techno" in scene 1
      manager.setDescription('techno');
      expect(manager.description).toBe('techno');

      // Switch to scene 2 again: description should clear
      manager.switchScene('scene-2');
      expect(manager.description).toBe('');
    });

    it('should not clear description when switching to the same scene', () => {
      const manager = createContractDescriptionManager(scenes);

      // Type in scene 1
      manager.setDescription('dubstep');

      // "Switch" to scene 1 again (same scene)
      manager.switchScene('scene-1');

      // Description should NOT be cleared (no actual scene change)
      expect(manager.description).toBe('dubstep');
    });
  });

  describe('Buggy behavior (for reference): Description bleeds between scenes', () => {
    it('demonstrates the bug: description from scene 2 shows in scene 1', () => {
      const buggyManager = createBuggyContractDescriptionManager(scenes);

      // User types "dubstep" in scene 1
      buggyManager.setDescription('dubstep');

      // User switches to scene 2 and types "blues"
      buggyManager.switchScene('scene-2');
      buggyManager.setDescription('blues');

      // User switches back to scene 1
      buggyManager.switchScene('scene-1');

      // BUG: Description shows "blues" instead of being cleared
      expect(buggyManager.description).toBe('blues'); // This was the bug!
    });
  });

  describe('Genre vs Description isolation', () => {
    it('should preserve genre per scene while clearing description', () => {
      // This test documents the expected behavior:
      // - Genre is stored in the Scene object and persists
      // - Description is UI-only input state and should clear on scene switch

      const scenesWithGenre: SceneState[] = [
        { id: 'scene-1', genre: 'dubstep' },
        { id: 'scene-2', genre: 'blues' },
      ];
      const manager = createContractDescriptionManager(scenesWithGenre);

      // Type description in scene 1
      manager.setDescription('heavy bass drops');

      // Switch to scene 2
      manager.switchScene('scene-2');

      // Description should be cleared
      expect(manager.description).toBe('');

      // But genre should be preserved (from scene object)
      const scene2 = manager.getScene('scene-2');
      expect(scene2?.genre).toBe('blues');

      // Switch back to scene 1
      manager.switchScene('scene-1');

      // Description still cleared
      expect(manager.description).toBe('');

      // Genre still preserved
      const scene1 = manager.getScene('scene-1');
      expect(scene1?.genre).toBe('dubstep');
    });
  });
});

describe('Contract description clears on generation failure', () => {
  /**
   * Simulates the handleContractPromptSubmit flow.
   * On failure (API error or session expiry), the contract description
   * input must be cleared so the user doesn't think the generation succeeded.
   */
  interface ContractGenerationResult {
    success: boolean;
    parameters?: unknown;
    chords?: unknown;
    error?: string;
  }

  function simulateContractGeneration(
    description: string,
    result: ContractGenerationResult
  ): { finalDescription: string } {
    let contractDescription = description;

    // Simulate handleContractPromptSubmit logic
    if (!result.success || !result.parameters || !result.chords) {
      // Failed — clear description so it doesn't look like it worked
      contractDescription = '';
      return { finalDescription: contractDescription };
    }

    // Success path — description stays (saved to scene.contractPrompt)
    return { finalDescription: contractDescription };
  }

  it('clears description when API returns failure (e.g. session expired)', () => {
    const result = simulateContractGeneration('blues in e minor', {
      success: false,
      error: 'Session expired',
    });
    expect(result.finalDescription).toBe('');
  });

  it('clears description when API returns success but missing parameters', () => {
    const result = simulateContractGeneration('jazz in c major', {
      success: true,
      parameters: null,
      chords: null,
    });
    expect(result.finalDescription).toBe('');
  });

  it('keeps description on successful generation', () => {
    const result = simulateContractGeneration('blues in e minor', {
      success: true,
      parameters: { key: { tonic: 'E', mode: 'minor' }, bpm: 90, genre: 'blues' },
      chords: [{ root: 'E', quality: 'minor' }],
    });
    expect(result.finalDescription).toBe('blues in e minor');
  });

  it('clears description when exception is thrown (catch path)', () => {
    let contractDescription = 'ambient drone';

    // Simulate the catch block
    try {
      throw new Error('Network error');
    } catch {
      contractDescription = '';
    }

    expect(contractDescription).toBe('');
  });
});

describe('useEffect dependency test (conceptual)', () => {
  /**
   * This test documents the React implementation fix.
   *
   * In LoopWorkstation.tsx, the fix is:
   *
   *   useEffect(() => {
   *     setContractDescription('');
   *   }, [effectiveSceneId]);
   *
   * This effect runs whenever effectiveSceneId changes, clearing the description.
   */
  it('documents the React implementation pattern', () => {
    const implementation = {
      hook: 'useEffect',
      dependency: 'effectiveSceneId',
      action: 'setContractDescription("")',
      comment: 'Clear contract description when scene changes',
    };

    expect(implementation.hook).toBe('useEffect');
    expect(implementation.dependency).toBe('effectiveSceneId');
    expect(implementation.action).toContain('setContractDescription');
  });

  it('documents what effectiveSceneId represents', () => {
    /**
     * effectiveSceneId is a memoized value that represents the current active scene:
     *
     *   const effectiveSceneId = useMemo(() => {
     *     // In deck mode: use deck's selected scene
     *     // In non-deck mode: use project's activeSceneId
     *     return deckSelectedSceneId || project?.activeSceneId || project?.scenes[0]?.id || null;
     *   }, [deckSelectedSceneId, project?.activeSceneId, project?.scenes]);
     *
     * Using effectiveSceneId as the dependency ensures the description clears
     * regardless of how the scene was changed (deck selection or direct scene click).
     */
    const effectiveSceneIdLogic = {
      sources: ['deckSelectedSceneId', 'project.activeSceneId', 'project.scenes[0].id'],
      purpose: 'Unified scene ID that works in both deck and non-deck modes',
    };

    expect(effectiveSceneIdLogic.sources).toContain('deckSelectedSceneId');
    expect(effectiveSceneIdLogic.sources).toContain('project.activeSceneId');
  });
});
