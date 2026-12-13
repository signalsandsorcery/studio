/**
 * useArcaneBackgrounds — assigns shuffled arcane background images to accordion sections.
 *
 * On first call per session, shuffles the bundled image pool. Each section ID
 * gets a unique image — no two panes share the same background within a session.
 * If there are more sections than images, excess sections get no background.
 *
 * The pool is module-level so all component instances share the same assignments.
 *
 * Entirely synchronous. No async, no loading states, no network.
 * All errors caught silently — worst case returns empty style objects.
 */

import { useCallback } from 'react';
import type React from 'react';
import { ARCANE_BACKGROUNDS } from '../assets/arcane-backgrounds';

/** Fisher-Yates shuffle (in-place, returns same array) */
function shuffle<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ── Module-level singleton (shared across all hook instances per session) ──

/** Shuffled pool of image URLs, created once per session */
let sessionPool: string[] | null = null;

/** Map of section ID → image URL (guaranteed unique per section) */
const sectionAssignments = new Map<string, string>();

/** Next unassigned index in the shuffled pool */
let nextPoolIndex = 0;

/** Initialize or return the shuffled pool */
function getPool(): string[] {
  if (!sessionPool) {
    sessionPool = shuffle([...ARCANE_BACKGROUNDS]);
    sectionAssignments.clear();
    nextPoolIndex = 0;
  }
  return sessionPool;
}

/** Assign a unique image to a section ID (or return existing assignment) */
function assignImage(sectionId: string): string | null {
  // Return existing assignment
  if (sectionAssignments.has(sectionId)) {
    return sectionAssignments.get(sectionId)!;
  }

  const pool = getPool();
  if (pool.length === 0 || nextPoolIndex >= pool.length) {
    // No more unique images available
    return null;
  }

  const url = pool[nextPoolIndex];
  nextPoolIndex++;
  sectionAssignments.set(sectionId, url);
  return url;
}

// ── Hook ──

interface ArcaneBackgroundsResult {
  /** Get the CSS style object for a given accordion section ID */
  getBackgroundStyle: (sectionId: string) => React.CSSProperties;
}

/**
 * Hook that provides unique, randomized arcane background assignments per session.
 *
 * Usage:
 * ```tsx
 * const { getBackgroundStyle } = useArcaneBackgrounds();
 * <AccordionSection backgroundStyle={getBackgroundStyle('scenes')} ... />
 * ```
 */
export function useArcaneBackgrounds(): ArcaneBackgroundsResult {
  const getBackgroundStyle = useCallback(
    (sectionId: string): React.CSSProperties => {
      try {
        const url = assignImage(sectionId);
        if (!url) return {};
        return { '--arcane-bg': url } as React.CSSProperties;
      } catch {
        return {};
      }
    },
    []
  );

  return { getBackgroundStyle };
}

/**
 * Reset the session pool (for testing only).
 * @internal
 */
export function _resetArcanePool(): void {
  sessionPool = null;
  sectionAssignments.clear();
  nextPoolIndex = 0;
}
