/**
 * Unit tests for useAccordionState hook
 *
 * Tests the accordion state management with:
 * - Default expanded state (only scenes expanded)
 * - Toggle individual sections
 * - Expand/collapse all
 * - localStorage persistence
 * - isExpanded helper
 * - setExpanded direct setter
 * - Mutual exclusivity enforcement on initialization
 */

import { renderHook, act } from '@testing-library/react';
import { useAccordionState, AccordionSectionId, AccordionState } from '../useAccordionState';

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: jest.fn((key: string) => store[key] || null),
    setItem: jest.fn((key: string, value: string) => {
      store[key] = value;
    }),
    removeItem: jest.fn((key: string) => {
      delete store[key];
    }),
    clear: jest.fn(() => {
      store = {};
    }),
  };
})();

Object.defineProperty(window, 'localStorage', {
  value: localStorageMock,
});

describe('useAccordionState', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorageMock.clear();
  });

  describe('Default state', () => {
    it('should return only scenes expanded by default', () => {
      const { result } = renderHook(() => useAccordionState());

      expect(result.current.expandedSections).toEqual({
        scenes: true,
        transitions: false,
        chords: false,
        synths: false,
        samples: false,
        audio: false,
      });
    });

    it('should have isExpanded return true only for scenes by default', () => {
      const { result } = renderHook(() => useAccordionState());

      expect(result.current.isExpanded('scenes')).toBe(true);
      expect(result.current.isExpanded('chords')).toBe(false);
      expect(result.current.isExpanded('synths')).toBe(false);
      expect(result.current.isExpanded('samples')).toBe(false);
      expect(result.current.isExpanded('audio')).toBe(false);
      expect(result.current.isExpanded('transitions')).toBe(false);
    });

    it('should default unknown sections to false (collapsed)', () => {
      const { result } = renderHook(() => useAccordionState());

      expect(result.current.isExpanded('some-unknown-plugin')).toBe(false);
    });
  });

  describe('toggleSection', () => {
    it('should toggle a section from expanded to collapsed', () => {
      const { result } = renderHook(() => useAccordionState());

      act(() => {
        result.current.toggleSection('scenes');
      });

      expect(result.current.expandedSections.scenes).toBe(false);
      expect(result.current.isExpanded('scenes')).toBe(false);
    });

    it('should toggle a section from collapsed to expanded', () => {
      const { result } = renderHook(() => useAccordionState());

      // synths starts collapsed
      expect(result.current.isExpanded('synths')).toBe(false);

      // Expand it
      act(() => {
        result.current.toggleSection('synths');
      });
      expect(result.current.isExpanded('synths')).toBe(true);
    });

    it('should only affect the targeted section (no mutual exclusivity group)', () => {
      const { result } = renderHook(() => useAccordionState());

      act(() => {
        result.current.toggleSection('chords');
      });

      expect(result.current.expandedSections.chords).toBe(true);
      expect(result.current.expandedSections.scenes).toBe(true);
      // synths stays collapsed (was already false)
      expect(result.current.expandedSections.synths).toBe(false);
    });
  });

  describe('setExpanded', () => {
    it('should set a section to collapsed', () => {
      const { result } = renderHook(() => useAccordionState());

      act(() => {
        result.current.setExpanded('scenes', false);
      });

      expect(result.current.isExpanded('scenes')).toBe(false);
    });

    it('should set a section to expanded', () => {
      const { result } = renderHook(() => useAccordionState());

      act(() => {
        result.current.setExpanded('synths', true);
      });

      expect(result.current.isExpanded('synths')).toBe(true);
    });
  });

  describe('expandAll', () => {
    it('should expand all sections', () => {
      const { result } = renderHook(() => useAccordionState());

      act(() => {
        result.current.expandAll();
      });

      expect(result.current.expandedSections).toEqual({
        scenes: true,
        transitions: true,
        chords: true,
        synths: true,
        samples: true,
        audio: true,
      });
    });
  });

  describe('collapseAll', () => {
    it('should collapse all sections', () => {
      const { result } = renderHook(() => useAccordionState());

      act(() => {
        result.current.collapseAll();
      });

      expect(result.current.expandedSections).toEqual({
        scenes: false,
        transitions: false,
        chords: false,
        synths: false,
        samples: false,
        audio: false,
      });
    });
  });

  describe('localStorage persistence', () => {
    it('should save state to localStorage when persistToStorage is true', () => {
      const { result } = renderHook(() => useAccordionState(true));

      act(() => {
        result.current.toggleSection('scenes');
      });

      expect(localStorageMock.setItem).toHaveBeenCalledWith(
        'sas-accordion-state',
        JSON.stringify({
          scenes: false,
          transitions: false,
          chords: false,
          synths: false,
          samples: false,
          audio: false,
        })
      );
    });

    it('should load state from localStorage on mount', () => {
      const savedState: AccordionState = {
        scenes: false,
        transitions: false,
        chords: false,
        synths: true,
        samples: false,
        audio: false,
      };
      localStorageMock.getItem.mockReturnValue(JSON.stringify(savedState));

      const { result } = renderHook(() => useAccordionState(true));

      expect(result.current.expandedSections).toEqual(savedState);
    });

    it('should use default state when localStorage is empty', () => {
      localStorageMock.getItem.mockReturnValue(null);

      const { result } = renderHook(() => useAccordionState(true));

      expect(result.current.expandedSections).toEqual({
        scenes: true,
        transitions: false,
        chords: false,
        synths: false,
        samples: false,
        audio: false,
      });
    });

    it('should merge partial saved state with defaults', () => {
      // Only scenes saved as false
      localStorageMock.getItem.mockReturnValue(JSON.stringify({ scenes: false }));

      const { result } = renderHook(() => useAccordionState(true));

      expect(result.current.expandedSections).toEqual({
        scenes: false,
        transitions: false,
        chords: false,
        synths: false,
        samples: false,
        audio: false,
      });
    });

    it('should not save to localStorage when persistToStorage is false', () => {
      const { result } = renderHook(() => useAccordionState(false));

      act(() => {
        result.current.toggleSection('scenes');
      });

      expect(localStorageMock.setItem).not.toHaveBeenCalled();
    });

    it('should handle invalid JSON in localStorage gracefully', () => {
      localStorageMock.getItem.mockReturnValue('invalid json{{{');

      // Should not throw and should use default state
      const { result } = renderHook(() => useAccordionState(true));

      expect(result.current.expandedSections).toEqual({
        scenes: true,
        transitions: false,
        chords: false,
        synths: false,
        samples: false,
        audio: false,
      });
    });
  });

  describe('Function stability (useCallback)', () => {
    it('should return stable function references', () => {
      const { result, rerender } = renderHook(() => useAccordionState());

      const initialToggle = result.current.toggleSection;
      const initialExpand = result.current.expandAll;
      const initialCollapse = result.current.collapseAll;
      const initialSetExpanded = result.current.setExpanded;

      rerender();

      expect(result.current.toggleSection).toBe(initialToggle);
      expect(result.current.expandAll).toBe(initialExpand);
      expect(result.current.collapseAll).toBe(initialCollapse);
      expect(result.current.setExpanded).toBe(initialSetExpanded);
    });
  });

  describe('mutuallyExclusiveGroups', () => {
    const exclusiveOptions = {
      mutuallyExclusiveGroups: [['chords', 'synths', 'samples', 'audio']],
    };

    it('expanding a grouped section collapses others in the group', () => {
      const { result } = renderHook(() => useAccordionState(exclusiveOptions));

      // All grouped sections start collapsed. Expand synths.
      act(() => {
        result.current.toggleSection('synths');
      });

      expect(result.current.isExpanded('synths')).toBe(true);
      expect(result.current.isExpanded('chords')).toBe(false);
      expect(result.current.isExpanded('samples')).toBe(false);
      expect(result.current.isExpanded('audio')).toBe(false);
    });

    it('expanding one grouped section closes the previously open one', () => {
      const { result } = renderHook(() => useAccordionState(exclusiveOptions));

      // Open synths
      act(() => {
        result.current.toggleSection('synths');
      });
      expect(result.current.isExpanded('synths')).toBe(true);

      // Open samples — synths should close
      act(() => {
        result.current.toggleSection('samples');
      });
      expect(result.current.isExpanded('samples')).toBe(true);
      expect(result.current.isExpanded('synths')).toBe(false);
    });

    it('sections outside the group are unaffected', () => {
      const { result } = renderHook(() => useAccordionState(exclusiveOptions));

      // scenes is not in the exclusive group, starts expanded
      expect(result.current.isExpanded('scenes')).toBe(true);

      // Expand synths in the group
      act(() => {
        result.current.toggleSection('synths');
      });

      // scenes still expanded
      expect(result.current.isExpanded('scenes')).toBe(true);
    });

    it('toggling scenes does not affect grouped sections', () => {
      const { result } = renderHook(() => useAccordionState(exclusiveOptions));

      // Open synths in the group
      act(() => {
        result.current.toggleSection('synths');
      });

      // Now toggle scenes — synths should remain open
      act(() => {
        result.current.toggleSection('scenes');
      });
      expect(result.current.isExpanded('scenes')).toBe(false);
      expect(result.current.isExpanded('synths')).toBe(true);
    });

    it('enforces single open section when setExpanded opens a grouped section', () => {
      const { result } = renderHook(() =>
        useAccordionState({ persistToStorage: false, mutuallyExclusiveGroups: [['scenes', 'chords', 'drums']] })
      );
      act(() => result.current.setExpanded('chords', true));
      expect(['scenes', 'chords', 'drums'].map(result.current.isExpanded)).toEqual([false, true, false]);
    });

    it('skips hidden sections when wrapping away from the sole open section', () => {
      const { result } = renderHook(() =>
        useAccordionState({
          persistToStorage: false,
          mutuallyExclusiveGroups: [['scenes', 'chords', 'drums', 'bass', 'synths']],
          isSectionVisible: (id) => id !== 'bass',
        })
      );
      act(() => result.current.openSection('drums'));
      expect(result.current.isExpanded('drums')).toBe(true);
      act(() => result.current.toggleSection('drums'));
      expect(result.current.isExpanded('drums')).toBe(false);
      expect(result.current.isExpanded('bass')).toBe(false);
      expect(result.current.isExpanded('synths')).toBe(true);
    });

    it('clicking the sole expanded section opens the next one below', () => {
      const { result } = renderHook(() => useAccordionState(exclusiveOptions));

      // Make synths the only expanded section (synths is index 1 in group)
      act(() => {
        result.current.toggleSection('synths');
      });
      expect(result.current.isExpanded('synths')).toBe(true);

      // Click synths again — should close synths and open samples (next in group)
      act(() => {
        result.current.toggleSection('synths');
      });
      expect(result.current.isExpanded('synths')).toBe(false);
      expect(result.current.isExpanded('samples')).toBe(true);
    });

    it('clicking the last section in the group wraps to the first', () => {
      const { result } = renderHook(() => useAccordionState(exclusiveOptions));

      // Open audio (last in group: chords, synths, samples, audio)
      act(() => {
        result.current.toggleSection('audio');
      });
      expect(result.current.isExpanded('audio')).toBe(true);

      // Click audio again — should wrap to chords (first in group)
      act(() => {
        result.current.toggleSection('audio');
      });
      expect(result.current.isExpanded('audio')).toBe(false);
      expect(result.current.isExpanded('chords')).toBe(true);
    });

    it('enforces mutual exclusivity on stale localStorage state', () => {
      // Simulate stale localStorage with multiple sections expanded in the same group
      const staleState: AccordionState = {
        scenes: true,
        transitions: false,
        chords: true,
        synths: true,
        samples: false,
        audio: false,
      };
      localStorageMock.getItem.mockReturnValue(JSON.stringify(staleState));

      const { result } = renderHook(() => useAccordionState(exclusiveOptions));

      // Only the first expanded section in the group (chords) should survive
      expect(result.current.isExpanded('chords')).toBe(true);
      expect(result.current.isExpanded('synths')).toBe(false);
      expect(result.current.isExpanded('samples')).toBe(false);
      expect(result.current.isExpanded('audio')).toBe(false);
      // scenes is outside the group, unaffected
      expect(result.current.isExpanded('scenes')).toBe(true);
    });
  });
});
