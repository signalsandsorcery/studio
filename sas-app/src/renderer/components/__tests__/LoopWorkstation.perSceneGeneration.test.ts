/**
 * LoopWorkstation Per-Scene Generation Isolation Tests
 *
 * Tests that contract generation and compose/bulk-add state are properly
 * isolated per scene. When generating a contract for scene 1 and switching
 * to scene 2, scene 2's UI should not be blocked.
 *
 * Uses the same state-simulation pattern as LoopWorkstation.contractDescription.test.ts
 * to test the logic without full React component rendering.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';

// ── Types ──────────────────────────────────────────────────────────────────────

interface LoopTrack {
  id: string;
  name: string;
  sceneId: string;
  generating: boolean;
}

/**
 * Simulates the per-scene generation state management in LoopWorkstation.
 * Models the Set/Map-based state introduced to replace global booleans.
 */
interface PerSceneGenerationManager {
  // ── Contract generation ──
  /** Is contract generation in progress for this scene? */
  isGeneratingContractForScene: (sceneId: string) => boolean;
  /** Start contract generation for a scene */
  startContractGeneration: (sceneId: string) => void;
  /** Finish contract generation for a scene */
  finishContractGeneration: (sceneId: string) => void;

  // ── Bulk add / compose ──
  /** Is bulk generation in progress for this scene? */
  isBulkGeneratingForScene: (sceneId: string) => boolean;
  /** Start bulk generation for a scene */
  startBulkGeneration: (sceneId: string) => void;
  /** Finish bulk generation for a scene */
  finishBulkGeneration: (sceneId: string) => void;
  /** Get placeholder tracks for a scene */
  getBulkTracksForScene: (sceneId: string) => LoopTrack[];
  /** Set placeholder tracks for a scene */
  setBulkTracksForScene: (sceneId: string, tracks: LoopTrack[]) => void;

  // ── Scanner ──
  /** Whether scanner should be paused (any scene generating) */
  shouldPauseScanner: () => boolean;

  // ── Derived state for current scene ──
  /** Switch active scene */
  switchScene: (sceneId: string) => void;
  /** Current active scene ID */
  activeSceneId: string;
  /** Derived: is contract generating for current scene? */
  isGeneratingContractForCurrentScene: () => boolean;
  /** Derived: is bulk generating for current scene? */
  isBulkGeneratingForCurrentScene: () => boolean;
  /** Derived: current scene's bulk tracks */
  currentSceneBulkTracks: () => LoopTrack[];
}

function createPerSceneGenerationManager(
  initialSceneId: string
): PerSceneGenerationManager {
  const generatingContractScenes = new Set<string>();
  const bulkGeneratingScenes = new Set<string>();
  const bulkAddTracksByScene = new Map<string, LoopTrack[]>();
  let activeSceneId = initialSceneId;

  return {
    // ── Contract generation ──
    isGeneratingContractForScene: (sceneId: string): boolean =>
      generatingContractScenes.has(sceneId),
    startContractGeneration: (sceneId: string): void => {
      generatingContractScenes.add(sceneId);
    },
    finishContractGeneration: (sceneId: string): void => {
      generatingContractScenes.delete(sceneId);
    },

    // ── Bulk add / compose ──
    isBulkGeneratingForScene: (sceneId: string): boolean =>
      bulkGeneratingScenes.has(sceneId),
    startBulkGeneration: (sceneId: string): void => {
      bulkGeneratingScenes.add(sceneId);
      bulkAddTracksByScene.set(sceneId, []);
    },
    finishBulkGeneration: (sceneId: string): void => {
      bulkGeneratingScenes.delete(sceneId);
      bulkAddTracksByScene.delete(sceneId);
    },
    getBulkTracksForScene: (sceneId: string): LoopTrack[] =>
      bulkAddTracksByScene.get(sceneId) ?? [],
    setBulkTracksForScene: (sceneId: string, tracks: LoopTrack[]): void => {
      bulkAddTracksByScene.set(sceneId, tracks);
    },

    // ── Scanner ──
    shouldPauseScanner: (): boolean => bulkGeneratingScenes.size > 0,

    // ── Derived state ──
    switchScene: (sceneId: string): void => {
      activeSceneId = sceneId;
    },
    get activeSceneId(): string {
      return activeSceneId;
    },
    isGeneratingContractForCurrentScene: (): boolean =>
      generatingContractScenes.has(activeSceneId),
    isBulkGeneratingForCurrentScene: (): boolean =>
      bulkGeneratingScenes.has(activeSceneId),
    currentSceneBulkTracks: (): LoopTrack[] =>
      bulkAddTracksByScene.get(activeSceneId) ?? [],
  };
}

/**
 * Simulates the BPM conformance logic from LoopWorkstation.
 * Uses a ref-like pattern: tempoAtStart is captured before await,
 * projectTempoRef tracks the latest value.
 */
interface BpmConformanceManager {
  /** Current project tempo (simulates projectTempoRef.current) */
  projectTempo: number;
  /** Set project tempo (simulates handleTempoChange updating ref) */
  setProjectTempo: (bpm: number) => void;
  /**
   * Simulate a contract completion with BPM conformance logic.
   * Returns { action, bpm } describing what happened.
   */
  resolveContractBpm: (
    tempoAtStart: number,
    extractedBpm: number,
    bpmLockStatus: { isLocked: boolean }
  ) => { action: 'set' | 'conform-concurrent' | 'conform-locked' | 'unchanged'; bpm: number };
  /** Capture tempo at start of generation (simulates const tempoAtStart = projectTempoRef.current) */
  captureTempoAtStart: () => number;
}

function createBpmConformanceManager(initialTempo: number): BpmConformanceManager {
  let projectTempo = initialTempo;

  return {
    get projectTempo(): number { return projectTempo; },
    setProjectTempo: (bpm: number): void => { projectTempo = bpm; },
    captureTempoAtStart: (): number => projectTempo,
    resolveContractBpm: (
      tempoAtStart: number,
      extractedBpm: number,
      bpmLockStatus: { isLocked: boolean }
    ): { action: 'set' | 'conform-concurrent' | 'conform-locked' | 'unchanged'; bpm: number } => {
      const currentTempo = projectTempo;
      const tempoChangedDuringGeneration = currentTempo !== tempoAtStart;

      if (tempoChangedDuringGeneration) {
        // Another concurrent contract already set BPM → conform
        return { action: 'conform-concurrent', bpm: currentTempo };
      }

      if (bpmLockStatus.isLocked) {
        // Standard lock (2+ scenes/transitions)
        return { action: 'conform-locked', bpm: currentTempo };
      }

      if (extractedBpm !== currentTempo) {
        // Not locked, BPM differs → set it
        projectTempo = extractedBpm;
        return { action: 'set', bpm: extractedBpm };
      }

      return { action: 'unchanged', bpm: currentTempo };
    }
  };
}

/**
 * Simulates progress persistence Maps from LoopWorkstation.
 * Progress is stored per-scene and restored when switching back.
 */
interface ProgressPersistenceManager {
  getContractProgress: (sceneId: string) => number;
  setContractProgress: (sceneId: string, progress: number) => void;
  clearContractProgress: (sceneId: string) => void;
  getComposeProgress: (sceneId: string) => number;
  setComposeProgress: (sceneId: string, progress: number) => void;
  clearComposeProgress: (sceneId: string) => void;
  getBulkTrackProgress: (trackId: string) => number;
  setBulkTrackProgress: (sceneId: string, trackId: string, progress: number) => void;
  clearBulkTrackProgress: (sceneId: string) => void;
}

function createProgressPersistenceManager(): ProgressPersistenceManager {
  const contractProgress = new Map<string, number>();
  const composeProgress = new Map<string, number>();
  const bulkTrackProgress = new Map<string, Map<string, number>>();

  return {
    getContractProgress: (sceneId: string): number => contractProgress.get(sceneId) ?? 0,
    setContractProgress: (sceneId: string, progress: number): void => {
      contractProgress.set(sceneId, progress);
    },
    clearContractProgress: (sceneId: string): void => { contractProgress.delete(sceneId); },

    getComposeProgress: (sceneId: string): number => composeProgress.get(sceneId) ?? 0,
    setComposeProgress: (sceneId: string, progress: number): void => {
      composeProgress.set(sceneId, progress);
    },
    clearComposeProgress: (sceneId: string): void => { composeProgress.delete(sceneId); },

    getBulkTrackProgress: (trackId: string): number => {
      for (const sceneMap of bulkTrackProgress.values()) {
        const p = sceneMap.get(trackId);
        if (p !== undefined) return p;
      }
      return 0;
    },
    setBulkTrackProgress: (sceneId: string, trackId: string, progress: number): void => {
      if (!bulkTrackProgress.has(sceneId)) {
        bulkTrackProgress.set(sceneId, new Map());
      }
      bulkTrackProgress.get(sceneId)!.set(trackId, progress);
    },
    clearBulkTrackProgress: (sceneId: string): void => { bulkTrackProgress.delete(sceneId); },
  };
}

// ── Helper to make placeholder tracks ──────────────────────────────────────────

function makePlaceholders(sceneId: string, count: number): LoopTrack[] {
  return Array.from({ length: count }, (_, i): LoopTrack => ({
    id: `bulk-placeholder-${sceneId}-${i}`,
    name: `track-${i}`,
    sceneId,
    generating: true,
  }));
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('LoopWorkstation Per-Scene Generation Isolation', () => {
  let manager: PerSceneGenerationManager;

  beforeEach(() => {
    manager = createPerSceneGenerationManager('scene-1');
  });

  describe('Contract Generation Isolation', () => {
    it('1. scene-2 input NOT disabled when scene-1 is generating', () => {
      manager.startContractGeneration('scene-1');
      expect(manager.isGeneratingContractForCurrentScene()).toBe(true);

      manager.switchScene('scene-2');
      expect(manager.isGeneratingContractForCurrentScene()).toBe(false);
    });

    it('2. both scenes can generate contracts concurrently', () => {
      manager.startContractGeneration('scene-1');
      manager.startContractGeneration('scene-2');

      expect(manager.isGeneratingContractForScene('scene-1')).toBe(true);
      expect(manager.isGeneratingContractForScene('scene-2')).toBe(true);
    });

    it('3. scene-1 contract completes without affecting scene-2', () => {
      manager.startContractGeneration('scene-1');
      manager.startContractGeneration('scene-2');

      manager.finishContractGeneration('scene-1');

      expect(manager.isGeneratingContractForScene('scene-1')).toBe(false);
      expect(manager.isGeneratingContractForScene('scene-2')).toBe(true);
    });

    it('4. scene-1 contract fails without affecting scene-2', () => {
      manager.startContractGeneration('scene-1');
      manager.startContractGeneration('scene-2');

      // Simulate failure (same cleanup path as success)
      manager.finishContractGeneration('scene-1');

      expect(manager.isGeneratingContractForScene('scene-1')).toBe(false);
      expect(manager.isGeneratingContractForScene('scene-2')).toBe(true);
    });

    it('5. cleanup for deleted scene does not crash', () => {
      manager.startContractGeneration('scene-deleted');

      // Should not throw even if scene no longer exists
      expect(() => {
        manager.finishContractGeneration('scene-deleted');
      }).not.toThrow();

      expect(manager.isGeneratingContractForScene('scene-deleted')).toBe(false);
    });
  });

  describe('Bulk Add / Compose Isolation', () => {
    it('6. compose button NOT disabled when switching away from generating scene', () => {
      manager.startBulkGeneration('scene-1');
      expect(manager.isBulkGeneratingForCurrentScene()).toBe(true);

      manager.switchScene('scene-2');
      expect(manager.isBulkGeneratingForCurrentScene()).toBe(false);
    });

    it('7. both scenes can compose concurrently', () => {
      manager.startBulkGeneration('scene-1');
      manager.startBulkGeneration('scene-2');

      expect(manager.isBulkGeneratingForScene('scene-1')).toBe(true);
      expect(manager.isBulkGeneratingForScene('scene-2')).toBe(true);
    });

    it('8. scene-1 compose completes without affecting scene-2 placeholders', () => {
      manager.startBulkGeneration('scene-1');
      manager.startBulkGeneration('scene-2');

      const scene2Placeholders = makePlaceholders('scene-2', 4);
      manager.setBulkTracksForScene('scene-2', scene2Placeholders);

      manager.finishBulkGeneration('scene-1');

      expect(manager.isBulkGeneratingForScene('scene-1')).toBe(false);
      expect(manager.getBulkTracksForScene('scene-2')).toHaveLength(4);
      expect(manager.isBulkGeneratingForScene('scene-2')).toBe(true);
    });

    it('9. placeholder tracks are scoped per-scene', () => {
      manager.startBulkGeneration('scene-1');
      manager.startBulkGeneration('scene-2');

      const scene1Placeholders = makePlaceholders('scene-1', 6);
      const scene2Placeholders = makePlaceholders('scene-2', 3);
      manager.setBulkTracksForScene('scene-1', scene1Placeholders);
      manager.setBulkTracksForScene('scene-2', scene2Placeholders);

      // Scene 1 active: see scene 1's 6 tracks
      expect(manager.currentSceneBulkTracks()).toHaveLength(6);
      expect(manager.currentSceneBulkTracks()[0].sceneId).toBe('scene-1');

      // Switch to scene 2: see scene 2's 3 tracks
      manager.switchScene('scene-2');
      expect(manager.currentSceneBulkTracks()).toHaveLength(3);
      expect(manager.currentSceneBulkTracks()[0].sceneId).toBe('scene-2');
    });

    it('10. onTracksPlanned with wrong sceneId is ignored (event routing)', () => {
      manager.startBulkGeneration('scene-1');

      // Simulate event arriving for scene-2 while scene-1 is generating
      // The actual LoopWorkstation guards: if (event.sceneId !== capturedSceneId) return;
      const capturedSceneId = 'scene-1';
      const incomingEvent = { sceneId: 'scene-2', plans: [{ role: 'bass', description: 'funky bass' }] };

      // Guard check
      const shouldProcess = incomingEvent.sceneId === capturedSceneId;
      expect(shouldProcess).toBe(false);

      // Scene-1 tracks should remain empty (not polluted by scene-2 event)
      expect(manager.getBulkTracksForScene('scene-1')).toHaveLength(0);
    });

    it('11. onTrackUpdate with wrong sceneId is ignored (event routing)', () => {
      manager.startBulkGeneration('scene-1');
      const placeholders = makePlaceholders('scene-1', 4);
      manager.setBulkTracksForScene('scene-1', placeholders);

      // Simulate event for wrong scene
      const capturedSceneId = 'scene-1';
      const incomingEvent = { sceneId: 'scene-2', planIndex: 0, status: 'completed' as const };

      const shouldProcess = incomingEvent.sceneId === capturedSceneId;
      expect(shouldProcess).toBe(false);

      // Scene-1 placeholders should remain unchanged
      expect(manager.getBulkTracksForScene('scene-1')[0].generating).toBe(true);
    });
  });

  describe('Scanner Pause', () => {
    it('12. scanner paused when two scenes are generating', () => {
      manager.startBulkGeneration('scene-1');
      manager.startBulkGeneration('scene-2');

      expect(manager.shouldPauseScanner()).toBe(true);
    });

    it('13. scanner still paused when one scene finishes but another is running', () => {
      manager.startBulkGeneration('scene-1');
      manager.startBulkGeneration('scene-2');

      manager.finishBulkGeneration('scene-1');

      expect(manager.shouldPauseScanner()).toBe(true);
    });

    it('14. scanner resumes when all scenes finish', () => {
      manager.startBulkGeneration('scene-1');
      manager.startBulkGeneration('scene-2');

      manager.finishBulkGeneration('scene-1');
      manager.finishBulkGeneration('scene-2');

      expect(manager.shouldPauseScanner()).toBe(false);
    });
  });

  describe('Derived state switches with active scene', () => {
    it('derived values reflect the active scene, not a global flag', () => {
      manager.startContractGeneration('scene-1');
      manager.startBulkGeneration('scene-1');
      const placeholders = makePlaceholders('scene-1', 5);
      manager.setBulkTracksForScene('scene-1', placeholders);

      // Active = scene-1: everything is active
      expect(manager.isGeneratingContractForCurrentScene()).toBe(true);
      expect(manager.isBulkGeneratingForCurrentScene()).toBe(true);
      expect(manager.currentSceneBulkTracks()).toHaveLength(5);

      // Switch to scene-2: nothing is active
      manager.switchScene('scene-2');
      expect(manager.isGeneratingContractForCurrentScene()).toBe(false);
      expect(manager.isBulkGeneratingForCurrentScene()).toBe(false);
      expect(manager.currentSceneBulkTracks()).toHaveLength(0);

      // Switch back to scene-1: still active
      manager.switchScene('scene-1');
      expect(manager.isGeneratingContractForCurrentScene()).toBe(true);
      expect(manager.isBulkGeneratingForCurrentScene()).toBe(true);
      expect(manager.currentSceneBulkTracks()).toHaveLength(5);
    });
  });
});

// ── Track Dedup Tests ─────────────────────────────────────────────────────────

describe('Track Dedup: Placeholders vs DB Tracks', () => {
  /**
   * Simulates the renderer's track list merging logic.
   * During bulk generation, only placeholders should render to prevent 2N tracks.
   * After generation completes (placeholders cleared), only DB tracks render.
   */
  function getRenderedTracks(
    currentSceneBulkTracks: LoopTrack[],
    getActiveSceneTracks: () => LoopTrack[]
  ): LoopTrack[] {
    if (currentSceneBulkTracks.length > 0) {
      return currentSceneBulkTracks;
    }
    return getActiveSceneTracks();
  }

  it('shows only placeholders during bulk generation (no DB tracks merged)', () => {
    const placeholders = makePlaceholders('scene-1', 6);
    const dbTracks: LoopTrack[] = [
      { id: 'db-1', name: 'sas-a1b2', sceneId: 'scene-1', generating: false },
      { id: 'db-2', name: 'sas-c3d4', sceneId: 'scene-1', generating: false },
    ];

    const rendered = getRenderedTracks(placeholders, () => dbTracks);

    expect(rendered).toHaveLength(6);
    expect(rendered.every(t => t.id.startsWith('bulk-placeholder-'))).toBe(true);
  });

  it('shows only DB tracks when no placeholders exist (generation complete)', () => {
    const dbTracks: LoopTrack[] = [
      { id: 'db-1', name: 'sas-a1b2', sceneId: 'scene-1', generating: false },
      { id: 'db-2', name: 'sas-c3d4', sceneId: 'scene-1', generating: false },
      { id: 'db-3', name: 'sas-e5f6', sceneId: 'scene-1', generating: false },
    ];

    const rendered = getRenderedTracks([], () => dbTracks);

    expect(rendered).toHaveLength(3);
    expect(rendered.every(t => t.id.startsWith('db-'))).toBe(true);
  });

  it('shows empty list when no placeholders and no DB tracks', () => {
    const rendered = getRenderedTracks([], () => []);
    expect(rendered).toHaveLength(0);
  });

  it('prevents duplicate tracks even when names differ between placeholders and DB', () => {
    // This is the exact bug scenario: placeholder names are role names ("kicks", "bass")
    // while DB track names are auto-generated ("sas-1068"). The old name-based dedup
    // would show both sets (2N tracks). The new logic shows only placeholders.
    const placeholders: LoopTrack[] = [
      { id: 'bulk-placeholder-scene-1-0', name: 'kicks', sceneId: 'scene-1', generating: true },
      { id: 'bulk-placeholder-scene-1-1', name: 'bass', sceneId: 'scene-1', generating: true },
    ];
    const dbTracks: LoopTrack[] = [
      { id: 'db-1', name: 'sas-1068', sceneId: 'scene-1', generating: false },
      { id: 'db-2', name: 'sas-2099', sceneId: 'scene-1', generating: false },
    ];

    const rendered = getRenderedTracks(placeholders, () => dbTracks);

    // Should show exactly 2 (placeholders only), NOT 4 (the old broken behavior)
    expect(rendered).toHaveLength(2);
    expect(rendered.every(t => t.id.startsWith('bulk-placeholder-'))).toBe(true);
  });
});

// ── BPM Conformance Tests ───────────────────────────────────────────────────────

describe('BPM Conformance with Concurrent Contracts', () => {
  let bpmManager: ReturnType<typeof createBpmConformanceManager>;

  beforeEach(() => {
    bpmManager = createBpmConformanceManager(120);
  });

  it('first contract to complete sets BPM', () => {
    // Both contracts capture tempo at start (120 BPM)
    const tempoAtStartA = bpmManager.captureTempoAtStart();
    const tempoAtStartB = bpmManager.captureTempoAtStart();

    // Contract A completes first with 140 BPM — no lock, no concurrent change
    const resultA = bpmManager.resolveContractBpm(tempoAtStartA, 140, { isLocked: false });
    expect(resultA.action).toBe('set');
    expect(resultA.bpm).toBe(140);
    expect(bpmManager.projectTempo).toBe(140);

    // Contract B completes with 90 BPM — detects tempo changed during generation
    const resultB = bpmManager.resolveContractBpm(tempoAtStartB, 90, { isLocked: false });
    expect(resultB.action).toBe('conform-concurrent');
    expect(resultB.bpm).toBe(140); // Conforms to A's BPM, not its own
  });

  it('second contract conforms even when BPM lock says unlocked', () => {
    const tempoAtStartA = bpmManager.captureTempoAtStart();
    const tempoAtStartB = bpmManager.captureTempoAtStart();

    // A sets BPM
    bpmManager.resolveContractBpm(tempoAtStartA, 140, { isLocked: false });

    // B detects concurrent change — isLocked status is irrelevant
    const resultB = bpmManager.resolveContractBpm(tempoAtStartB, 90, { isLocked: false });
    expect(resultB.action).toBe('conform-concurrent');
    expect(resultB.bpm).toBe(140);
  });

  it('if tempo unchanged during generation, standard lock check applies', () => {
    const tempoAtStart = bpmManager.captureTempoAtStart();

    // No concurrent change, but lock says locked
    const result = bpmManager.resolveContractBpm(tempoAtStart, 140, { isLocked: true });
    expect(result.action).toBe('conform-locked');
    expect(result.bpm).toBe(120); // Stays at original
  });

  it('if tempo unchanged and not locked, BPM is set normally', () => {
    const tempoAtStart = bpmManager.captureTempoAtStart();

    const result = bpmManager.resolveContractBpm(tempoAtStart, 140, { isLocked: false });
    expect(result.action).toBe('set');
    expect(result.bpm).toBe(140);
    expect(bpmManager.projectTempo).toBe(140);
  });

  it('if extracted BPM matches current, action is unchanged', () => {
    const tempoAtStart = bpmManager.captureTempoAtStart();

    const result = bpmManager.resolveContractBpm(tempoAtStart, 120, { isLocked: false });
    expect(result.action).toBe('unchanged');
    expect(result.bpm).toBe(120);
  });

  it('three concurrent contracts: only first sets BPM', () => {
    const tempoA = bpmManager.captureTempoAtStart(); // 120
    const tempoB = bpmManager.captureTempoAtStart(); // 120
    const tempoC = bpmManager.captureTempoAtStart(); // 120

    // A wins — sets to 100
    const rA = bpmManager.resolveContractBpm(tempoA, 100, { isLocked: false });
    expect(rA.action).toBe('set');

    // B conforms
    const rB = bpmManager.resolveContractBpm(tempoB, 150, { isLocked: false });
    expect(rB.action).toBe('conform-concurrent');
    expect(rB.bpm).toBe(100);

    // C conforms
    const rC = bpmManager.resolveContractBpm(tempoC, 80, { isLocked: false });
    expect(rC.action).toBe('conform-concurrent');
    expect(rC.bpm).toBe(100);
  });
});

// ── Progress Persistence Tests ──────────────────────────────────────────────────

describe('Progress Bar Persistence on Scene Switch', () => {
  let progress: ReturnType<typeof createProgressPersistenceManager>;

  beforeEach(() => {
    progress = createProgressPersistenceManager();
  });

  describe('Contract progress persistence', () => {
    it('contract progress persists on scene switch', () => {
      // Scene-1 progress reaches 42%
      progress.setContractProgress('scene-1', 42);

      // Switch to scene-2 — scene-1's progress is still stored
      expect(progress.getContractProgress('scene-1')).toBe(42);
      expect(progress.getContractProgress('scene-2')).toBe(0); // Default
    });

    it('contract progress cleaned up when generation completes', () => {
      progress.setContractProgress('scene-1', 75);
      progress.clearContractProgress('scene-1');

      expect(progress.getContractProgress('scene-1')).toBe(0);
    });

    it('no cross-scene contract progress pollution', () => {
      progress.setContractProgress('scene-1', 30);
      progress.setContractProgress('scene-2', 60);

      expect(progress.getContractProgress('scene-1')).toBe(30);
      expect(progress.getContractProgress('scene-2')).toBe(60);

      // Clearing scene-1 doesn't affect scene-2
      progress.clearContractProgress('scene-1');
      expect(progress.getContractProgress('scene-1')).toBe(0);
      expect(progress.getContractProgress('scene-2')).toBe(60);
    });
  });

  describe('Compose progress persistence', () => {
    it('compose progress persists on scene switch', () => {
      progress.setComposeProgress('scene-1', 55);

      expect(progress.getComposeProgress('scene-1')).toBe(55);
      expect(progress.getComposeProgress('scene-2')).toBe(0);
    });

    it('compose progress cleaned up when generation completes', () => {
      progress.setComposeProgress('scene-1', 80);
      progress.clearComposeProgress('scene-1');

      expect(progress.getComposeProgress('scene-1')).toBe(0);
    });
  });

  describe('Bulk placeholder progress persistence', () => {
    it('bulk track progress persists on scene switch', () => {
      progress.setBulkTrackProgress('scene-1', 'bulk-placeholder-scene-1-0', 25);
      progress.setBulkTrackProgress('scene-1', 'bulk-placeholder-scene-1-1', 50);

      // Switch to scene-2 — scene-1 track progress still stored
      expect(progress.getBulkTrackProgress('bulk-placeholder-scene-1-0')).toBe(25);
      expect(progress.getBulkTrackProgress('bulk-placeholder-scene-1-1')).toBe(50);
    });

    it('bulk track progress cleaned up when generation completes', () => {
      progress.setBulkTrackProgress('scene-1', 'bulk-placeholder-scene-1-0', 70);
      progress.clearBulkTrackProgress('scene-1');

      expect(progress.getBulkTrackProgress('bulk-placeholder-scene-1-0')).toBe(0);
    });

    it('no cross-scene bulk track progress pollution', () => {
      progress.setBulkTrackProgress('scene-1', 'bulk-placeholder-scene-1-0', 30);
      progress.setBulkTrackProgress('scene-2', 'bulk-placeholder-scene-2-0', 60);

      expect(progress.getBulkTrackProgress('bulk-placeholder-scene-1-0')).toBe(30);
      expect(progress.getBulkTrackProgress('bulk-placeholder-scene-2-0')).toBe(60);

      // Clearing scene-1 doesn't affect scene-2
      progress.clearBulkTrackProgress('scene-1');
      expect(progress.getBulkTrackProgress('bulk-placeholder-scene-1-0')).toBe(0);
      expect(progress.getBulkTrackProgress('bulk-placeholder-scene-2-0')).toBe(60);
    });
  });
});
