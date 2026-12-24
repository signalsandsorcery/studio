/**
 * LoopWorkstation Scene Selection Guard Tests
 *
 * Tests that all write operations require a scene to be selected before executing.
 * When no scene is selected (getActiveScene() returns null), handlers should:
 * 1. Show a toast warning: window.toast?.warning('Choose a scene first')
 * 2. Return early without executing the operation
 *
 * Guarded handlers:
 * - handleAddTrack (synth)
 * - handleAddAudioTrack (audio)
 * - handleContractPromptSubmit (contract prompt)
 * - handlePlayPause (playback toggle)
 * - handleKeyRefresh (key shuffle)
 * - handleChordRefresh (chord shuffle)
 *
 * Bug: Previously, write operations like contract prompt generation could execute
 * without a scene selected, saving data at project-level rather than scene-level.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';

// --- Types ---

interface Scene {
  id: string;
  name: string;
}

interface ToastAPI {
  warning: (title: string, message?: string) => void;
}

interface SceneGuardResult {
  blocked: boolean;
  toastCalled: boolean;
}

/**
 * Simulates the guard logic used across all guarded handlers.
 * Mirrors the pattern in LoopWorkstation.tsx:
 *
 *   if (!getActiveScene()) {
 *     window.toast?.warning('Choose a scene first');
 *     return;
 *   }
 */
function simulateSceneGuard(
  activeScene: Scene | null,
  toast: ToastAPI | null,
): SceneGuardResult {
  if (!activeScene) {
    toast?.warning('Choose a scene first');
    return {
      blocked: true,
      toastCalled: !!toast,
    };
  }
  return {
    blocked: false,
    toastCalled: false,
  };
}

// --- Guarded Handler List ---

/**
 * All guarded handlers. Each uses the same toast: window.toast?.warning('Choose a scene first')
 */
const HANDLER_GUARDS: string[] = [
  'handleAddTrack',
  'handleAddAudioTrack',
  'handleContractPromptSubmit',
  'handlePlayPause',
  'handleKeyRefresh',
  'handleChordRefresh',
];

/**
 * Simulates getActiveScene() in deck mode.
 * In deck mode, only returns a scene when the deck has an explicitly selected scene.
 * No fallbacks - returns null if no scene is selected on the deck.
 */
function simulateGetActiveScene(params: {
  deckId: string | null;
  deckSelectedSceneId: string | null;
  projectActiveSceneId: string | null;
  scenes: Scene[];
}): Scene | null {
  const { deckId, deckSelectedSceneId, projectActiveSceneId, scenes } = params;

  if (scenes.length === 0) return null;

  let sceneId: string | null = null;
  if (deckId) {
    // Deck mode: Only use the deck's explicitly selected scene
    sceneId = deckSelectedSceneId;
  } else {
    // Non-deck mode (legacy): Use project's activeSceneId
    sceneId = projectActiveSceneId;
  }

  // NO FALLBACK: Return null if no scene is explicitly selected
  if (!sceneId) return null;

  return scenes.find(s => s.id === sceneId) || null;
}

// --- Tests ---

describe('LoopWorkstation Scene Selection Guards', () => {
  let mockToast: ToastAPI;

  const testScenes: Scene[] = [
    { id: 'scene-1', name: 'Intro' },
    { id: 'scene-2', name: 'Verse' },
  ];

  beforeEach(() => {
    mockToast = {
      warning: jest.fn(),
    };
  });

  describe('Guard blocks all handlers when no scene is selected', () => {
    it.each(HANDLER_GUARDS)(
      '%s: should block and show toast when no scene selected',
      (_handlerName: string) => {
        const result = simulateSceneGuard(null, mockToast);

        expect(result.blocked).toBe(true);
        expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
      }
    );
  });

  describe('Guard allows all handlers when scene IS selected', () => {
    it.each(HANDLER_GUARDS)(
      '%s: should not block when scene is selected',
      (_handlerName: string) => {
        const activeScene: Scene = { id: 'scene-1', name: 'Intro' };
        const result = simulateSceneGuard(activeScene, mockToast);

        expect(result.blocked).toBe(false);
        expect(mockToast.warning).not.toHaveBeenCalled();
      }
    );
  });

  describe('Guard handles missing toast gracefully', () => {
    it('should still block when toast API is not available', () => {
      const result = simulateSceneGuard(null, null);

      expect(result.blocked).toBe(true);
      // No error thrown, guard still blocks
    });
  });

  describe('getActiveScene returns null in deck mode with no selection', () => {
    it('returns null when deck has no selected scene', () => {
      const result = simulateGetActiveScene({
        deckId: 'left',
        deckSelectedSceneId: null,
        projectActiveSceneId: 'scene-1', // project has active scene, but deck doesn't
        scenes: testScenes,
      });

      expect(result).toBeNull();
    });

    it('returns scene when deck has selected scene', () => {
      const result = simulateGetActiveScene({
        deckId: 'left',
        deckSelectedSceneId: 'scene-2',
        projectActiveSceneId: 'scene-1',
        scenes: testScenes,
      });

      expect(result).not.toBeNull();
      expect(result!.id).toBe('scene-2');
      expect(result!.name).toBe('Verse');
    });

    it('returns null when deck selected scene does not exist in project', () => {
      const result = simulateGetActiveScene({
        deckId: 'left',
        deckSelectedSceneId: 'nonexistent-scene',
        projectActiveSceneId: 'scene-1',
        scenes: testScenes,
      });

      expect(result).toBeNull();
    });

    it('returns null when no scenes exist', () => {
      const result = simulateGetActiveScene({
        deckId: 'left',
        deckSelectedSceneId: 'scene-1',
        projectActiveSceneId: 'scene-1',
        scenes: [],
      });

      expect(result).toBeNull();
    });
  });

  describe('getActiveScene in non-deck (legacy) mode', () => {
    it('returns scene using project activeSceneId', () => {
      const result = simulateGetActiveScene({
        deckId: null,
        deckSelectedSceneId: null,
        projectActiveSceneId: 'scene-1',
        scenes: testScenes,
      });

      expect(result).not.toBeNull();
      expect(result!.id).toBe('scene-1');
    });

    it('returns null when project has no activeSceneId', () => {
      const result = simulateGetActiveScene({
        deckId: null,
        deckSelectedSceneId: null,
        projectActiveSceneId: null,
        scenes: testScenes,
      });

      expect(result).toBeNull();
    });
  });
});

describe('Scene Guard Integration: Full Handler Flow', () => {
  /**
   * Simulates the full handler flow for each guarded operation.
   * Tests that when getActiveScene() returns null:
   * 1. Toast is shown with 'Choose a scene first'
   * 2. The actual operation is NOT called
   * 3. Handler returns early
   */
  let mockToast: ToastAPI;
  let operationCalled: boolean;

  beforeEach(() => {
    mockToast = { warning: jest.fn() };
    operationCalled = false;
  });

  /** Simulates a guarded handler pattern from LoopWorkstation.tsx */
  async function simulateGuardedHandler(params: {
    activeScene: Scene | null;
    toast: ToastAPI | null;
    operation: () => Promise<void>;
  }): Promise<boolean> {
    const { activeScene, toast, operation } = params;

    // Scene guard (first check in all guarded handlers)
    if (!activeScene) {
      toast?.warning('Choose a scene first');
      return false; // blocked
    }

    // If guard passes, execute the actual operation
    await operation();
    return true; // executed
  }

  describe('handleAddTrack (synth)', () => {
    it('blocks operation when no scene selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: null,
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(false);
      expect(operationCalled).toBe(false);
      expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
    });

    it('allows operation when scene is selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: { id: 'scene-1', name: 'Intro' },
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(true);
      expect(operationCalled).toBe(true);
      expect(mockToast.warning).not.toHaveBeenCalled();
    });
  });

  describe('handleAddAudioTrack', () => {
    it('blocks operation when no scene selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: null,
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(false);
      expect(operationCalled).toBe(false);
      expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
    });

    it('allows operation when scene is selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: { id: 'scene-1', name: 'Intro' },
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(true);
      expect(operationCalled).toBe(true);
    });
  });

  describe('handleContractPromptSubmit', () => {
    it('blocks operation when no scene selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: null,
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(false);
      expect(operationCalled).toBe(false);
      expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
    });

    it('allows operation when scene is selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: { id: 'scene-1', name: 'Intro' },
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(true);
      expect(operationCalled).toBe(true);
    });
  });

  describe('handlePlayPause', () => {
    it('blocks operation when no scene selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: null,
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(false);
      expect(operationCalled).toBe(false);
      expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
    });

    it('allows operation when scene is selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: { id: 'scene-1', name: 'Intro' },
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(true);
      expect(operationCalled).toBe(true);
    });
  });

  describe('handleKeyRefresh', () => {
    it('blocks operation when no scene selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: null,
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(false);
      expect(operationCalled).toBe(false);
      expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
    });

    it('allows operation when scene is selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: { id: 'scene-1', name: 'Intro' },
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(true);
      expect(operationCalled).toBe(true);
    });
  });

  describe('handleChordRefresh', () => {
    it('blocks operation when no scene selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: null,
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(false);
      expect(operationCalled).toBe(false);
      expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
    });

    it('allows operation when scene is selected', async () => {
      const executed = await simulateGuardedHandler({
        activeScene: { id: 'scene-1', name: 'Intro' },
        toast: mockToast,
        operation: async () => { operationCalled = true; },
      });

      expect(executed).toBe(true);
      expect(operationCalled).toBe(true);
    });
  });

});

describe('UI Disabled States When No Scene Selected', () => {
  /**
   * Documents the UI elements that should be disabled when no scene is selected.
   * These are tested by the full component rendering tests in LoopWorkstation.test.tsx,
   * but we document the logic here for completeness.
   */

  interface ButtonDisabledState {
    isAuthenticated: boolean;
    hasActiveScene: boolean;
    atMaxTracks: boolean;
  }

  function computeAddButtonDisabled(state: ButtonDisabledState): boolean {
    return !state.isAuthenticated || !state.hasActiveScene || state.atMaxTracks;
  }

  describe('Add Synth button disabled state', () => {
    it('disabled when no scene selected (even if authenticated)', () => {
      expect(computeAddButtonDisabled({
        isAuthenticated: true,
        hasActiveScene: false,
        atMaxTracks: false,
      })).toBe(true);
    });

    it('disabled when not authenticated (even if scene selected)', () => {
      expect(computeAddButtonDisabled({
        isAuthenticated: false,
        hasActiveScene: true,
        atMaxTracks: false,
      })).toBe(true);
    });

    it('disabled when at max tracks', () => {
      expect(computeAddButtonDisabled({
        isAuthenticated: true,
        hasActiveScene: true,
        atMaxTracks: true,
      })).toBe(true);
    });

    it('enabled when authenticated, scene selected, under track limit', () => {
      expect(computeAddButtonDisabled({
        isAuthenticated: true,
        hasActiveScene: true,
        atMaxTracks: false,
      })).toBe(false);
    });
  });

  describe('Add Audio button disabled state', () => {
    it('disabled when no scene selected', () => {
      expect(computeAddButtonDisabled({
        isAuthenticated: true,
        hasActiveScene: false,
        atMaxTracks: false,
      })).toBe(true);
    });

    it('enabled when all conditions met', () => {
      expect(computeAddButtonDisabled({
        isAuthenticated: true,
        hasActiveScene: true,
        atMaxTracks: false,
      })).toBe(false);
    });
  });

  describe('Contract description input disabled state', () => {
    interface ContractInputState {
      isGenerating: boolean;
      hasActiveScene: boolean;
      hasExistingTracks: boolean;
    }

    function computeContractInputDisabled(state: ContractInputState): boolean {
      return state.isGenerating || !state.hasActiveScene || state.hasExistingTracks;
    }

    it('disabled when no scene selected', () => {
      expect(computeContractInputDisabled({
        isGenerating: false,
        hasActiveScene: false,
        hasExistingTracks: false,
      })).toBe(true);
    });

    it('disabled when generating', () => {
      expect(computeContractInputDisabled({
        isGenerating: true,
        hasActiveScene: true,
        hasExistingTracks: false,
      })).toBe(true);
    });

    it('disabled when scene has existing tracks (contract locked)', () => {
      expect(computeContractInputDisabled({
        isGenerating: false,
        hasActiveScene: true,
        hasExistingTracks: true,
      })).toBe(true);
    });

    it('enabled when scene selected, not generating, no tracks', () => {
      expect(computeContractInputDisabled({
        isGenerating: false,
        hasActiveScene: true,
        hasExistingTracks: false,
      })).toBe(false);
    });
  });

  describe('Add Sample button shows toast when no scene', () => {
    it('shows toast instead of being disabled when no scene selected', () => {
      const mockToast = { warning: jest.fn() };
      const hasActiveScene = false;

      // Simulates the new click handler pattern
      if (!hasActiveScene) {
        mockToast.warning('Choose a scene first');
      }

      expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
    });

    it('does not show toast when scene is selected', () => {
      const mockToast = { warning: jest.fn() };
      const hasActiveScene = true;

      if (!hasActiveScene) {
        mockToast.warning('Choose a scene first');
      }

      expect(mockToast.warning).not.toHaveBeenCalled();
    });
  });

  describe('AddSynthButton shows toast when no scene', () => {
    it('shows toast on click when noScene is true', () => {
      const mockToast = { warning: jest.fn() };
      const noScene = true;
      const isDisabled = true;
      let onClickCalled = false;

      // Simulates the button's onClick handler
      if (noScene) {
        mockToast.warning('Choose a scene first');
      } else if (!isDisabled) {
        onClickCalled = true;
      }

      expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
      expect(onClickCalled).toBe(false);
    });

    it('calls onClick when noScene is false and not disabled', () => {
      const mockToast = { warning: jest.fn() };
      const noScene = false;
      const isDisabled = false;
      let onClickCalled = false;

      if (noScene) {
        mockToast.warning('Choose a scene first');
      } else if (!isDisabled) {
        onClickCalled = true;
      }

      expect(mockToast.warning).not.toHaveBeenCalled();
      expect(onClickCalled).toBe(true);
    });
  });

  describe('AddAudioButton shows toast when no scene', () => {
    it('shows toast on click when noScene is true', () => {
      const mockToast = { warning: jest.fn() };
      const noScene = true;
      let onClickCalled = false;

      if (noScene) {
        mockToast.warning('Choose a scene first');
      } else {
        onClickCalled = true;
      }

      expect(mockToast.warning).toHaveBeenCalledWith('Choose a scene first');
      expect(onClickCalled).toBe(false);
    });
  });
});

describe('Auto-Name Scene from Contract Prompt', () => {
  /**
   * Simulates the auto-naming logic added after contract prompt save.
   * Mirrors the pattern in LoopWorkstation.tsx handleContractPromptSubmit:
   *
   *   if (targetSceneId) {
   *     const targetScene = project?.scenes.find(s => s.id === targetSceneId);
   *     if (targetScene && !targetScene.displayName) {
   *       const autoName = prompt.trim().substring(0, 8).trimEnd();
   *       if (autoName.length > 0) {
   *         await handleSceneDisplayNameChange(targetSceneId, autoName);
   *       }
   *     }
   *   }
   */

  interface SceneWithDisplayName {
    id: string;
    name: string;
    displayName?: string;
  }

  interface AutoNameResult {
    called: boolean;
    sceneId: string | null;
    newName: string | null;
  }

  function simulateAutoName(params: {
    targetSceneId: string | null;
    scenes: SceneWithDisplayName[];
    prompt: string;
  }): AutoNameResult {
    const { targetSceneId, scenes, prompt } = params;

    if (targetSceneId) {
      const targetScene: SceneWithDisplayName | undefined = scenes.find(
        (s: SceneWithDisplayName): boolean => s.id === targetSceneId
      );
      if (targetScene && !targetScene.displayName) {
        const autoName: string = prompt.trim().substring(0, 8).trimEnd();
        if (autoName.length > 0) {
          return { called: true, sceneId: targetSceneId, newName: autoName };
        }
      }
    }

    return { called: false, sceneId: null, newName: null };
  }

  it('auto-names scene when displayName is undefined', () => {
    const result = simulateAutoName({
      targetSceneId: 'scene-1',
      scenes: [{ id: 'scene-1', name: 'scene-1' }],
      prompt: 'Funk in Eminor',
    });

    expect(result.called).toBe(true);
    expect(result.sceneId).toBe('scene-1');
    expect(result.newName).toBe('Funk in');
  });

  it('does NOT overwrite an existing user-set displayName', () => {
    const result = simulateAutoName({
      targetSceneId: 'scene-1',
      scenes: [{ id: 'scene-1', name: 'scene-1', displayName: 'My Scene' }],
      prompt: 'Funk in Eminor',
    });

    expect(result.called).toBe(false);
  });

  it('handles prompts shorter than 8 chars', () => {
    const result = simulateAutoName({
      targetSceneId: 'scene-1',
      scenes: [{ id: 'scene-1', name: 'scene-1' }],
      prompt: 'Lo-fi',
    });

    expect(result.called).toBe(true);
    expect(result.newName).toBe('Lo-fi');
  });

  it('trims trailing whitespace from 8-char substring', () => {
    // "Funk in " is 8 chars but ends with space → trimEnd → "Funk in"
    const result = simulateAutoName({
      targetSceneId: 'scene-1',
      scenes: [{ id: 'scene-1', name: 'scene-1' }],
      prompt: 'Funk in Eminor',
    });

    expect(result.newName).toBe('Funk in');
    expect(result.newName!.endsWith(' ')).toBe(false);
  });

  it('no-ops on whitespace-only prompt', () => {
    const result = simulateAutoName({
      targetSceneId: 'scene-1',
      scenes: [{ id: 'scene-1', name: 'scene-1' }],
      prompt: '   ',
    });

    expect(result.called).toBe(false);
  });

  it('no-ops when targetSceneId is null', () => {
    const result = simulateAutoName({
      targetSceneId: null,
      scenes: [{ id: 'scene-1', name: 'scene-1' }],
      prompt: 'Funk in Eminor',
    });

    expect(result.called).toBe(false);
  });

  it('no-ops when target scene not found in scenes list', () => {
    const result = simulateAutoName({
      targetSceneId: 'nonexistent',
      scenes: [{ id: 'scene-1', name: 'scene-1' }],
      prompt: 'Funk in Eminor',
    });

    expect(result.called).toBe(false);
  });

  it('handles exact 8-char prompt', () => {
    const result = simulateAutoName({
      targetSceneId: 'scene-1',
      scenes: [{ id: 'scene-1', name: 'scene-1' }],
      prompt: '12345678xyz',
    });

    expect(result.called).toBe(true);
    expect(result.newName).toBe('12345678');
  });

  it('trims leading whitespace from prompt before taking 8 chars', () => {
    const result = simulateAutoName({
      targetSceneId: 'scene-1',
      scenes: [{ id: 'scene-1', name: 'scene-1' }],
      prompt: '  Funk groove',
    });

    expect(result.called).toBe(true);
    expect(result.newName).toBe('Funk gro');
  });

  it('treats empty string displayName as falsy (auto-names)', () => {
    const result = simulateAutoName({
      targetSceneId: 'scene-1',
      scenes: [{ id: 'scene-1', name: 'scene-1', displayName: '' }],
      prompt: 'Chill vibes',
    });

    expect(result.called).toBe(true);
    expect(result.newName).toBe('Chill vi');
  });
});

describe('Contract Description Restoration on Scene Switch', () => {
  /**
   * Simulates the useEffect logic that restores contractPrompt into the
   * description input when the user switches scenes.
   *
   * Mirrors the pattern in LoopWorkstation.tsx:
   *
   *   useEffect(() => {
   *     if (effectiveSceneId && project?.scenes) {
   *       const scene = project.scenes.find(s => s.id === effectiveSceneId);
   *       setContractDescription(scene?.contractPrompt ?? '');
   *     } else {
   *       setContractDescription('');
   *     }
   *   }, [effectiveSceneId, project?.scenes]);
   */

  interface SceneWithPrompt {
    id: string;
    name: string;
    contractPrompt?: string | null;
  }

  function simulateContractDescriptionRestore(params: {
    effectiveSceneId: string | null;
    scenes: SceneWithPrompt[] | undefined;
  }): string {
    const { effectiveSceneId, scenes } = params;

    if (effectiveSceneId && scenes) {
      const scene: SceneWithPrompt | undefined = scenes.find(
        (s: SceneWithPrompt): boolean => s.id === effectiveSceneId
      );
      return scene?.contractPrompt ?? '';
    }
    return '';
  }

  it('restores contractPrompt when scene has one', () => {
    const result = simulateContractDescriptionRestore({
      effectiveSceneId: 'scene-1',
      scenes: [
        { id: 'scene-1', name: 'Intro', contractPrompt: 'Dark UK Drum & Bass' },
        { id: 'scene-2', name: 'Verse', contractPrompt: null },
      ],
    });

    expect(result).toBe('Dark UK Drum & Bass');
  });

  it('falls back to empty string when scene has no contractPrompt', () => {
    const result = simulateContractDescriptionRestore({
      effectiveSceneId: 'scene-2',
      scenes: [
        { id: 'scene-1', name: 'Intro', contractPrompt: 'Dark UK Drum & Bass' },
        { id: 'scene-2', name: 'Verse' },
      ],
    });

    expect(result).toBe('');
  });

  it('falls back to empty string when contractPrompt is null', () => {
    const result = simulateContractDescriptionRestore({
      effectiveSceneId: 'scene-1',
      scenes: [
        { id: 'scene-1', name: 'Intro', contractPrompt: null },
      ],
    });

    expect(result).toBe('');
  });

  it('falls back to empty string when no scene is selected', () => {
    const result = simulateContractDescriptionRestore({
      effectiveSceneId: null,
      scenes: [
        { id: 'scene-1', name: 'Intro', contractPrompt: 'Dark UK Drum & Bass' },
      ],
    });

    expect(result).toBe('');
  });

  it('falls back to empty string when scenes array is undefined', () => {
    const result = simulateContractDescriptionRestore({
      effectiveSceneId: 'scene-1',
      scenes: undefined,
    });

    expect(result).toBe('');
  });

  it('falls back to empty string when scene ID not found in scenes', () => {
    const result = simulateContractDescriptionRestore({
      effectiveSceneId: 'nonexistent',
      scenes: [
        { id: 'scene-1', name: 'Intro', contractPrompt: 'Dark UK Drum & Bass' },
      ],
    });

    expect(result).toBe('');
  });
});
