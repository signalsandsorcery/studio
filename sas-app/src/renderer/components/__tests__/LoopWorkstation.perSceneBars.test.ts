/**
 * LoopWorkstation Per-Scene Bars UI Tests
 *
 * Pure-logic tests that mirror the predicates in LoopWorkstation.tsx for the
 * per-scene bars feature (2 / 4 / 8 / 16). Same state-simulation pattern as
 * LoopWorkstation.contractDescription.test.ts and LoopWorkstation.perSceneGeneration.test.ts.
 *
 * Coverage:
 *  - Bars selector `aria-pressed` reflects scene.bars (selected button highlight).
 *  - Chords accordion three-way branch: no-scene → placeholder, generating
 *    → regenerating panel (no description input, no bars selector), else →
 *    full content. Verifies the user-facing rule "hide contract during
 *    regeneration to avoid tampering".
 *  - Compose button gating predicate (`hasContract`) returns true for scenes
 *    of any bar configuration (2 / 4 / 8 / 16) when both contractPrompt and a
 *    non-empty chord progression are present. Regression for the "Compose
 *    disabled after non-4-bar regen" bug.
 */

import { describe, it, expect } from '@jest/globals';

// ── Types — mirror the relevant slices of LoopWorkstation state ──────────────

interface SimScene {
  id: string;
  bars: 2 | 4 | 8 | 16;
  contractPrompt: string | null;
  chordProgression: { chords: string[] } | null;
  genre?: string | null;
}

// ── Predicates lifted from LoopWorkstation.tsx ──────────────────────────────

/** Mirrors LoopWorkstation.tsx:3424 — the bars selector active button. */
function deriveActiveBars(scene: SimScene | null): 2 | 4 | 8 | 16 {
  return (scene?.bars ?? 4) as 2 | 4 | 8 | 16;
}

/** Mirrors LoopWorkstation.tsx:493 — the Compose gate. */
function hasContract(scene: SimScene | null): boolean {
  if (!scene) return false;
  const cp = scene.chordProgression;
  return !!(scene.genre || scene.contractPrompt) && !!(cp?.chords?.length);
}

/** Mirrors the three-way accordion branch starting at LoopWorkstation.tsx:3358. */
type AccordionBranch = 'placeholder' | 'regenerating' | 'content';
function deriveAccordionBranch(args: {
  scene: SimScene | null;
  isGeneratingContractForCurrentScene: boolean;
}): AccordionBranch {
  if (!args.scene) return 'placeholder';
  if (args.isGeneratingContractForCurrentScene) return 'regenerating';
  return 'content';
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('LoopWorkstation — bars selector active button', () => {
  it('returns 2 when scene.bars=2', () => {
    expect(deriveActiveBars({ id: 's', bars: 2, contractPrompt: null, chordProgression: null })).toBe(2);
  });

  it('returns 4 when scene.bars=4', () => {
    expect(deriveActiveBars({ id: 's', bars: 4, contractPrompt: null, chordProgression: null })).toBe(4);
  });

  it('returns 8 when scene.bars=8', () => {
    expect(deriveActiveBars({ id: 's', bars: 8, contractPrompt: null, chordProgression: null })).toBe(8);
  });

  it('returns 16 when scene.bars=16', () => {
    expect(deriveActiveBars({ id: 's', bars: 16, contractPrompt: null, chordProgression: null })).toBe(16);
  });

  it('falls back to 4 when scene is null (no active scene)', () => {
    expect(deriveActiveBars(null)).toBe(4);
  });

  it('falls back to 4 when scene.bars is missing (legacy/unloaded scene)', () => {
    // This is the bug we just fixed in project-binding-service.ts — before
    // the fix, loaded scenes had `bars` = undefined and the UI defaulted to 4.
    const partialScene = { id: 's', contractPrompt: null, chordProgression: null } as unknown as SimScene;
    expect(deriveActiveBars(partialScene)).toBe(4);
  });
});

describe('LoopWorkstation — chords accordion conditional rendering', () => {
  const sceneWithContent: SimScene = {
    id: 's1',
    bars: 4,
    contractPrompt: 'dark drum and bass',
    chordProgression: { chords: ['C:maj', 'F:maj', 'G:maj', 'A:min'] },
    genre: 'dnb',
  };

  it('renders the placeholder branch when no scene is active', () => {
    expect(deriveAccordionBranch({ scene: null, isGeneratingContractForCurrentScene: false }))
      .toBe('placeholder');
  });

  it('renders the regenerating branch when generation is in flight, hiding the description input and bars selector', () => {
    // The "hide contract during regeneration" rule. Caller never sees the
    // description input or bars buttons in this branch.
    expect(deriveAccordionBranch({
      scene: sceneWithContent,
      isGeneratingContractForCurrentScene: true,
    })).toBe('regenerating');
  });

  it('renders the regenerating branch even when the scene already has a contract — generation always wins over content', () => {
    expect(deriveAccordionBranch({
      scene: sceneWithContent,
      isGeneratingContractForCurrentScene: true,
    })).toBe('regenerating');
  });

  it('renders the content branch when a scene is active and not generating', () => {
    expect(deriveAccordionBranch({
      scene: sceneWithContent,
      isGeneratingContractForCurrentScene: false,
    })).toBe('content');
  });

  it('the regenerating branch takes precedence over the content branch even with an empty chord progression', () => {
    const empty: SimScene = { ...sceneWithContent, chordProgression: { chords: [] } };
    expect(deriveAccordionBranch({ scene: empty, isGeneratingContractForCurrentScene: true }))
      .toBe('regenerating');
  });
});

describe('LoopWorkstation — Compose button gating across bar configurations', () => {
  const buildChordsForBars = (bars: 2 | 4 | 8 | 16): string[] => {
    const result: string[] = [];
    for (let bar = 0; bar < bars; bar++) {
      for (let beat = 0; beat < 4; beat++) result.push('C:maj');
    }
    return result;
  };

  it('Compose is enabled for a 2-bar scene with a contract prompt and 8 chords', () => {
    const scene: SimScene = {
      id: 's',
      bars: 2,
      contractPrompt: 'slow dark jazz',
      chordProgression: { chords: buildChordsForBars(2) },
    };
    expect(scene.chordProgression!.chords).toHaveLength(8);
    expect(hasContract(scene)).toBe(true);
  });

  it('Compose is enabled for a 4-bar scene with a contract prompt and 16 chords', () => {
    const scene: SimScene = {
      id: 's',
      bars: 4,
      contractPrompt: 'slow dark jazz',
      chordProgression: { chords: buildChordsForBars(4) },
    };
    expect(scene.chordProgression!.chords).toHaveLength(16);
    expect(hasContract(scene)).toBe(true);
  });

  it('Compose is enabled for an 8-bar scene with a contract prompt and 32 chords', () => {
    const scene: SimScene = {
      id: 's',
      bars: 8,
      contractPrompt: 'slow dark jazz',
      chordProgression: { chords: buildChordsForBars(8) },
    };
    expect(scene.chordProgression!.chords).toHaveLength(32);
    expect(hasContract(scene)).toBe(true);
  });

  it('Compose is enabled for a 16-bar scene with a contract prompt and 64 chords', () => {
    const scene: SimScene = {
      id: 's',
      bars: 16,
      contractPrompt: 'slow dark jazz',
      chordProgression: { chords: buildChordsForBars(16) },
    };
    expect(scene.chordProgression!.chords).toHaveLength(64);
    expect(hasContract(scene)).toBe(true);
  });

  it('Compose is disabled when the chord progression is empty (regression guard for setSceneBars wipe path)', () => {
    // setSceneBars deletes the chord_progression row. Without the optimistic
    // setProject update in handleBarsChange / handleContractPromptSubmit,
    // the renderer reads an empty chords array and Compose stays disabled.
    const scene: SimScene = {
      id: 's',
      bars: 2,
      contractPrompt: 'slow dark jazz',
      chordProgression: { chords: [] },
    };
    expect(hasContract(scene)).toBe(false);
  });

  it('Compose is disabled when chordProgression is null', () => {
    const scene: SimScene = {
      id: 's',
      bars: 2,
      contractPrompt: 'slow dark jazz',
      chordProgression: null,
    };
    expect(hasContract(scene)).toBe(false);
  });

  it('Compose is disabled when neither genre nor contractPrompt is set, even with chords', () => {
    const scene: SimScene = {
      id: 's',
      bars: 4,
      contractPrompt: null,
      chordProgression: { chords: buildChordsForBars(4) },
      genre: null,
    };
    expect(hasContract(scene)).toBe(false);
  });
});

// ── Bar-change regeneration guard (riff-daddy bars-9-16 gap) ─────────────────

/**
 * Mirrors LoopWorkstation.tsx:3091 — the handleBarsChange guard that refuses to
 * persist a regenerated progression whose beat-chord count doesn't cover the
 * NEW bar length. The contract service emits one chord per beat (bars × 4), so a
 * mismatch means late bars would be left silent. When this returns false the
 * handler aborts WITHOUT calling setBars, keeping the scene at its old length
 * rather than saving a gap. Backstops the barsAuthority:'caller' fix in case the
 * service ever returns a wrong-length grid.
 */
function regenProgressionCoversNewBars(chordCount: number, newBars: 2 | 4 | 8 | 16): boolean {
  return chordCount === newBars * 4;
}

describe('LoopWorkstation — bar-change regen guard (riff-daddy gap prevention)', () => {
  it('accepts a 16-bar regen that returns the full 64 beat-chords', () => {
    expect(regenProgressionCoversNewBars(64, 16)).toBe(true);
  });

  it('REJECTS the exact riff-daddy case: 32 beat-chords (8 bars) under a 16-bar regen', () => {
    // A stale "8 bars" prompt composed 32 chords while the scene grew to 16.
    // The guard refuses so bars 9-16 never persist empty.
    expect(regenProgressionCoversNewBars(32, 16)).toBe(false);
  });

  it('rejects the too-LONG direction: 64 beat-chords under a 4-bar regen', () => {
    expect(regenProgressionCoversNewBars(64, 4)).toBe(false);
  });

  it.each([2, 4, 8, 16] as const)('accepts an exact bars×4 grid for %i bars', (bars) => {
    expect(regenProgressionCoversNewBars(bars * 4, bars)).toBe(true);
  });

  it.each([2, 4, 8, 16] as const)('rejects a short grid (one beat missing) for %i bars', (bars) => {
    expect(regenProgressionCoversNewBars(bars * 4 - 1, bars)).toBe(false);
  });
});
