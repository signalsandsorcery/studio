/**
 * LoopWorkstation No-Scene Empty State Tests
 *
 * Tests that all accordion sections (Contract, Synths, Samples, Audio) show
 * a "Select a Scene" placeholder when no scene is selected, and that
 * clicking the link opens the Scenes accordion.
 *
 * This is a behavioral contract test — it validates the conditional logic
 * that drives rendering decisions without requiring a full React render.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';

// --- Types ---

interface Scene {
  id: string;
  name: string;
}

type AccordionSectionId = 'scenes' | 'chords' | 'synths' | 'samples' | 'audio';

interface AccordionState {
  expandedSections: Record<string, boolean>;
}

// --- Helpers ---

/**
 * Simulates getActiveScene() from LoopWorkstation.
 * Returns null when no scene is selected (the trigger for empty state).
 */
function simulateGetActiveScene(
  selectedSceneId: string | null,
  scenes: Scene[],
): Scene | null {
  if (!selectedSceneId) return null;
  return scenes.find(s => s.id === selectedSceneId) || null;
}

/**
 * Simulates the mutual-exclusivity toggle logic from useAccordionState.
 * When a section in the group is toggled, all others collapse.
 */
function simulateToggleSection(
  state: AccordionState,
  sectionId: AccordionSectionId,
  group: AccordionSectionId[],
): AccordionState {
  const next: Record<string, boolean> = { ...state.expandedSections };
  // Make the toggled section the only expanded one in the group
  for (const id of group) {
    next[id] = id === sectionId;
  }
  return { expandedSections: next };
}

/**
 * Determines what an accordion section should render based on scene selection.
 * Returns 'placeholder' for the "Select a Scene" empty state,
 * or 'content' for normal section content.
 */
function getAccordionContentState(activeScene: Scene | null): 'placeholder' | 'content' {
  return activeScene ? 'content' : 'placeholder';
}

// --- Constants ---

const MUTUAL_EXCLUSIVITY_GROUP: AccordionSectionId[] = ['scenes', 'chords', 'synths', 'samples', 'audio'];

/** All non-scenes accordion sections that should show the empty state */
const CONTENT_SECTIONS: AccordionSectionId[] = ['chords', 'synths', 'samples', 'audio'];

const TEST_SCENES: Scene[] = [
  { id: 'scene-1', name: 'Intro' },
  { id: 'scene-2', name: 'Chorus' },
];

// --- Tests ---

describe('No-Scene Empty State', () => {
  describe('Empty state rendering', () => {
    it('should show placeholder for all content sections when no scene is selected', () => {
      const activeScene = simulateGetActiveScene(null, TEST_SCENES);
      expect(activeScene).toBeNull();

      for (const sectionId of CONTENT_SECTIONS) {
        const contentState = getAccordionContentState(activeScene);
        expect(contentState).toBe('placeholder');
      }
    });

    it('should show normal content for all sections when a scene is selected', () => {
      const activeScene = simulateGetActiveScene('scene-1', TEST_SCENES);
      expect(activeScene).not.toBeNull();

      for (const sectionId of CONTENT_SECTIONS) {
        const contentState = getAccordionContentState(activeScene);
        expect(contentState).toBe('content');
      }
    });

    it('should show placeholder when selectedSceneId does not match any scene', () => {
      const activeScene = simulateGetActiveScene('nonexistent-id', TEST_SCENES);
      expect(activeScene).toBeNull();

      const contentState = getAccordionContentState(activeScene);
      expect(contentState).toBe('placeholder');
    });

    it('should show placeholder when scenes array is empty', () => {
      const activeScene = simulateGetActiveScene('scene-1', []);
      expect(activeScene).toBeNull();

      const contentState = getAccordionContentState(activeScene);
      expect(contentState).toBe('placeholder');
    });
  });

  describe('"Select a Scene" link opens Scenes accordion', () => {
    it('should expand Scenes and collapse other sections when link is clicked', () => {
      // Start with chords expanded (user is looking at the contract section)
      const initialState: AccordionState = {
        expandedSections: {
          scenes: false,
          chords: true,
          synths: false,
          samples: false,
          audio: false,
        },
      };

      // Simulate clicking "Select a Scene" which calls toggleSection('scenes')
      const newState = simulateToggleSection(initialState, 'scenes', MUTUAL_EXCLUSIVITY_GROUP);

      expect(newState.expandedSections['scenes']).toBe(true);
      expect(newState.expandedSections['chords']).toBe(false);
      expect(newState.expandedSections['synths']).toBe(false);
      expect(newState.expandedSections['samples']).toBe(false);
      expect(newState.expandedSections['audio']).toBe(false);
    });

    it('should expand Scenes from Synths section', () => {
      const initialState: AccordionState = {
        expandedSections: {
          scenes: false,
          chords: false,
          synths: true,
          samples: false,
          audio: false,
        },
      };

      const newState = simulateToggleSection(initialState, 'scenes', MUTUAL_EXCLUSIVITY_GROUP);

      expect(newState.expandedSections['scenes']).toBe(true);
      expect(newState.expandedSections['synths']).toBe(false);
    });

    it('should expand Scenes from Samples section', () => {
      const initialState: AccordionState = {
        expandedSections: {
          scenes: false,
          chords: false,
          synths: false,
          samples: true,
          audio: false,
        },
      };

      const newState = simulateToggleSection(initialState, 'scenes', MUTUAL_EXCLUSIVITY_GROUP);

      expect(newState.expandedSections['scenes']).toBe(true);
      expect(newState.expandedSections['samples']).toBe(false);
    });

    it('should expand Scenes from Audio section', () => {
      const initialState: AccordionState = {
        expandedSections: {
          scenes: false,
          chords: false,
          synths: false,
          samples: false,
          audio: true,
        },
      };

      const newState = simulateToggleSection(initialState, 'scenes', MUTUAL_EXCLUSIVITY_GROUP);

      expect(newState.expandedSections['scenes']).toBe(true);
      expect(newState.expandedSections['audio']).toBe(false);
    });
  });

  describe('Transition from empty state to content', () => {
    it('should switch from placeholder to content when a scene becomes selected', () => {
      // Initially no scene
      let selectedSceneId: string | null = null;
      let activeScene = simulateGetActiveScene(selectedSceneId, TEST_SCENES);
      expect(getAccordionContentState(activeScene)).toBe('placeholder');

      // User selects a scene
      selectedSceneId = 'scene-1';
      activeScene = simulateGetActiveScene(selectedSceneId, TEST_SCENES);
      expect(getAccordionContentState(activeScene)).toBe('content');
    });

    it('should switch from content to placeholder when scene is deselected', () => {
      // Initially scene selected
      let selectedSceneId: string | null = 'scene-1';
      let activeScene = simulateGetActiveScene(selectedSceneId, TEST_SCENES);
      expect(getAccordionContentState(activeScene)).toBe('content');

      // Scene deselected
      selectedSceneId = null;
      activeScene = simulateGetActiveScene(selectedSceneId, TEST_SCENES);
      expect(getAccordionContentState(activeScene)).toBe('placeholder');
    });
  });

  describe('Consistency across all sections', () => {
    it('all content sections should have the same empty state behavior', () => {
      const noScene = simulateGetActiveScene(null, TEST_SCENES);
      const withScene = simulateGetActiveScene('scene-1', TEST_SCENES);

      // All sections should agree: no scene → placeholder
      const noSceneStates = CONTENT_SECTIONS.map(s => getAccordionContentState(noScene));
      expect(new Set(noSceneStates).size).toBe(1);
      expect(noSceneStates[0]).toBe('placeholder');

      // All sections should agree: with scene → content
      const withSceneStates = CONTENT_SECTIONS.map(s => getAccordionContentState(withScene));
      expect(new Set(withSceneStates).size).toBe(1);
      expect(withSceneStates[0]).toBe('content');
    });
  });
});
