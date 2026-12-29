/**
 * useAccordionState Hook
 *
 * Manages the expand/collapse state for accordion sections in the LoopWorkstation.
 * Supports both system sections (fixed) and dynamic plugin sections.
 * Optionally persists state to localStorage for session memory.
 */

import { useState, useEffect, useCallback } from 'react';

/**
 * System section identifiers (always present, always rendered first).
 * Plugin sections use their plugin ID as the section identifier.
 */
export type SystemSectionId = 'scenes' | 'transitions' | 'chords' | 'synths' | 'samples' | 'audio';

/**
 * Section identifiers for accordion panels.
 * Can be a system section or any string (for plugin sections).
 */
export type AccordionSectionId = SystemSectionId | string;

/**
 * State object tracking which sections are expanded.
 * Dynamic map — plugin sections are added/removed at runtime.
 */
export type AccordionState = Record<string, boolean>;

/**
 * Return type for useAccordionState hook
 */
export interface UseAccordionStateReturn {
  /** Current expanded state for all sections */
  expandedSections: AccordionState;
  /** Toggle a single section's expanded state */
  toggleSection: (sectionId: AccordionSectionId) => void;
  /** Open a section and close the others in its group. A section that is already open stays open. */
  openSection: (sectionId: AccordionSectionId) => void;
  /** Expand a set of sections simultaneously (e.g. Contract + Drums + Synths after contract generation), closing unrelated sections in their group. */
  expandSectionsTogether: (sectionIds: AccordionSectionId[]) => void;
  /** Expand all sections */
  expandAll: () => void;
  /** Collapse all sections */
  collapseAll: () => void;
  /** Check if a specific section is expanded */
  isExpanded: (sectionId: AccordionSectionId) => boolean;
  /** Set expanded state for a specific section */
  setExpanded: (sectionId: AccordionSectionId, expanded: boolean) => void;
}

/**
 * Default state - only scenes expanded (one panel at a time)
 */
const DEFAULT_STATE: AccordionState = {
  scenes: true,
  transitions: false,
  chords: false,
  synths: false,
  samples: false,
  audio: false,
};

/** All system section IDs for expandAll/collapseAll */
const SYSTEM_SECTIONS: SystemSectionId[] = ['scenes', 'transitions', 'chords', 'synths', 'samples', 'audio'];

/**
 * LocalStorage key for persisting accordion state
 */
const STORAGE_KEY = 'sas-accordion-state';

/**
 * Options for useAccordionState hook
 */
export interface UseAccordionStateOptions {
  /** Whether to persist state to localStorage (default: true) */
  persistToStorage?: boolean;
  /** Groups of section IDs that are mutually exclusive.
   *  When a section in a group is expanded, all other sections in that group collapse.
   *  Sections not in any group behave independently. */
  mutuallyExclusiveGroups?: AccordionSectionId[][];
  /** Optional visibility predicate so wrapping away from the sole expanded section
   *  skips panels that are currently hidden/disabled. */
  isSectionVisible?: (sectionId: AccordionSectionId) => boolean;
}

/**
 * useAccordionState - Hook for managing accordion section expand/collapse state
 *
 * @param optionsOrPersist - Options object, or boolean for backwards-compatible persistToStorage
 * @returns Object with state and control functions
 *
 * @example
 * ```tsx
 * const { expandedSections, toggleSection, isExpanded } = useAccordionState();
 *
 * <AccordionSection
 *   id="synths"
 *   isExpanded={isExpanded('synths')}
 *   onToggle={toggleSection}
 * />
 * ```
 */
export function useAccordionState(optionsOrPersist: UseAccordionStateOptions | boolean = true): UseAccordionStateReturn {
  const options: UseAccordionStateOptions = typeof optionsOrPersist === 'boolean'
    ? { persistToStorage: optionsOrPersist }
    : optionsOrPersist;
  const { persistToStorage = true, mutuallyExclusiveGroups, isSectionVisible } = options;
  const [expandedSections, setExpandedSections] = useState<AccordionState>(() => {
    let state = { ...DEFAULT_STATE };

    // Initialize from localStorage if available
    if (persistToStorage && typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved) {
          const parsed = JSON.parse(saved) as AccordionState;
          state = { ...DEFAULT_STATE, ...parsed };
        }
      } catch (error) {
        console.warn('[useAccordionState] Failed to parse saved state:', error);
      }
    }

    // Enforce mutual exclusivity on loaded state — keep only the first expanded section per group
    if (mutuallyExclusiveGroups) {
      for (const group of mutuallyExclusiveGroups) {
        const firstExpanded = group.find((id) => state[id]);
        for (const id of group) {
          state[id] = id === firstExpanded;
        }
      }
    }

    return state;
  });

  // Persist to localStorage when state changes
  useEffect(() => {
    if (persistToStorage && typeof window !== 'undefined') {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(expandedSections));
      } catch (error) {
        console.warn('[useAccordionState] Failed to save state:', error);
      }
    }
  }, [expandedSections, persistToStorage]);

  /**
   * Toggle a single section's expanded state.
   * Unknown sections default to false (collapsed) before toggle.
   * If the section belongs to a mutually exclusive group, expanding it
   * will collapse all other sections in that group.
   */
  const toggleSection = useCallback((sectionId: AccordionSectionId): void => {
    setExpandedSections((prev) => {
      const wasExpanded = prev[sectionId] ?? false;

      // If no groups configured, just toggle normally
      if (!mutuallyExclusiveGroups) {
        return { ...prev, [sectionId]: !wasExpanded };
      }

      // Find which group this section belongs to (if any)
      const group = mutuallyExclusiveGroups.find((g) => g.includes(sectionId));
      if (!group) {
        // Not in any group, just toggle
        return { ...prev, [sectionId]: !wasExpanded };
      }

      // Check if this is the only expanded section in its group
      const expandedInGroup = group.filter((id) => prev[id] ?? false);
      const isOnlyExpandedInGroup = wasExpanded && expandedInGroup.length === 1 && expandedInGroup[0] === sectionId;

      if (isOnlyExpandedInGroup) {
        // Close this section and open the next visible one below it in the group (wraps around)
        const visibleGroup = isSectionVisible ? group.filter((id) => isSectionVisible(id)) : group;
        const cycle = visibleGroup.length > 0 ? visibleGroup : group;
        const currentIndex = cycle.indexOf(sectionId);
        const nextId = cycle[(currentIndex + 1) % cycle.length];
        const next = { ...prev, [sectionId]: false };
        for (const otherId of group) {
          next[otherId] = otherId === nextId;
        }
        return next;
      }

      // Beside another open one, the title that was pressed closes its own section and not the other one
      if (wasExpanded) return { ...prev, [sectionId]: false };

      // Make this the only expanded section in the group
      const next = { ...prev, [sectionId]: true };
      for (const otherId of group) {
        if (otherId !== sectionId) {
          next[otherId] = false;
        }
      }
      return next;
    });
  }, [mutuallyExclusiveGroups, isSectionVisible]);

  const openSection = useCallback((sectionId: AccordionSectionId): void => {
    setExpandedSections((prev) => {
      if (prev[sectionId]) return prev;
      const next = { ...prev };
      for (const id of mutuallyExclusiveGroups?.find((g) => g.includes(sectionId)) ?? []) next[id] = false;
      next[sectionId] = true;
      return next;
    });
  }, [mutuallyExclusiveGroups]);

  const expandSectionsTogether = useCallback((sectionIds: AccordionSectionId[]): void => {
    if (sectionIds.length === 0) return;
    setExpandedSections((prev) => {
      const keep = new Set(sectionIds);
      const next = { ...prev };
      for (const group of mutuallyExclusiveGroups ?? []) {
        if (group.some((id) => keep.has(id))) {
          for (const id of group) {
            next[id] = keep.has(id);
          }
        }
      }
      for (const id of sectionIds) {
        next[id] = true;
      }
      return next;
    });
  }, [mutuallyExclusiveGroups]);

  /**
   * Set expanded state for a specific section
   */
  const setExpanded = useCallback((sectionId: AccordionSectionId, expanded: boolean): void => {
    setExpandedSections((prev) => {
      if (!expanded || !mutuallyExclusiveGroups) {
        return { ...prev, [sectionId]: expanded };
      }
      const group = mutuallyExclusiveGroups.find((g) => g.includes(sectionId));
      if (!group) {
        return { ...prev, [sectionId]: expanded };
      }
      const next = { ...prev };
      for (const otherId of group) {
        next[otherId] = otherId === sectionId;
      }
      return next;
    });
  }, [mutuallyExclusiveGroups]);

  /**
   * Expand all sections (system + any currently tracked plugin sections)
   */
  const expandAll = useCallback((): void => {
    setExpandedSections((prev) => {
      const next: AccordionState = {};
      // Set all system sections to true
      for (const id of SYSTEM_SECTIONS) {
        next[id] = true;
      }
      // Also set any existing plugin sections to true
      for (const key of Object.keys(prev)) {
        next[key] = true;
      }
      return next;
    });
  }, []);

  /**
   * Collapse all sections (system + any currently tracked plugin sections)
   */
  const collapseAll = useCallback((): void => {
    setExpandedSections((prev) => {
      const next: AccordionState = {};
      // Set all system sections to false
      for (const id of SYSTEM_SECTIONS) {
        next[id] = false;
      }
      // Also set any existing plugin sections to false
      for (const key of Object.keys(prev)) {
        next[key] = false;
      }
      return next;
    });
  }, []);

  /**
   * Check if a specific section is expanded.
   * Unknown sections default to false (collapsed).
   */
  const isExpanded = useCallback(
    (sectionId: AccordionSectionId): boolean => {
      return expandedSections[sectionId] ?? false;
    },
    [expandedSections]
  );

  return {
    expandedSections,
    toggleSection,
    openSection,
    expandSectionsTogether,
    expandAll,
    collapseAll,
    isExpanded,
    setExpanded,
  };
}

export default useAccordionState;
