/**
 * Playback Sequence Integration Tests (Step-by-Step)
 *
 * These tests simulate long sequences of playback actions with assertions at every step.
 * Each step executes an action and verifies the expected state, eliminating the need
 * for slow manual testing.
 *
 * Key Design:
 * - MuteStateTracker: Tracks actual mute state changes (not just call counts)
 * - step() helper: Executes action + asserts state after each operation
 * - StepExpectation: Declares expected state per step
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  PlaybackRuleEngine,
  getPlaybackRuleEngine,
  resetPlaybackRuleEngine,
} from '../playback-rule-engine';
import type { DeckId } from '../../../shared/types/deck.types';

// =============================================================================
// Types
// =============================================================================

interface EngineCallRecord {
  method: string;
  args: unknown[];
  timestamp: number;
}

interface StepExpectation {
  /** Decks expected to be playing */
  playing?: DeckId[];
  /** Decks expected to be stopped */
  stopped?: DeckId[];
  /** Scenes expected to be unmuted (will produce audio) */
  unmuted?: string[];
  /** Scenes expected to be muted (will NOT produce audio) */
  muted?: string[];
  /** Decks expected to be unmuted at bus level */
  decksUnmuted?: DeckId[];
  /** Decks expected to be muted at bus level */
  decksMuted?: DeckId[];
  /** Engine method calls expected (method name with optional arg check) */
  engineCalls?: string[];
  /** Engine method calls that should NOT have been made (deck independence check) */
  noEngineCalls?: string[];
}

interface TestContext {
  engine: PlaybackRuleEngine;
  tracker: MuteStateTracker;
  stepNumber: number;
}

type StepSnapshot = {
  sceneMuteState: Map<string, boolean>;
  deckMuteState: Map<DeckId, boolean>;
  callHistory: EngineCallRecord[];
  deckStates: Map<DeckId, { isPlaying: boolean }>;
};

// =============================================================================
// MuteStateTracker - Tracks cumulative mute state
// =============================================================================

class MuteStateTracker {
  private sceneMuteState: Map<string, boolean> = new Map();
  private deckMuteState: Map<DeckId, boolean> = new Map();
  private callHistory: EngineCallRecord[] = [];
  private stepCallHistory: EngineCallRecord[] = [];

  constructor() {
    // Initialize all scenes as muted (safe default)
    this.sceneMuteState.set('engine-scene-a', true);
    this.sceneMuteState.set('engine-scene-b', true);
    this.sceneMuteState.set('engine-scene-c', true);
    this.sceneMuteState.set('engine-scene-d', true);

    // Initialize all decks as unmuted
    this.deckMuteState.set('loop-a', false);
    this.deckMuteState.set('loop-b', false);
  }

  /**
   * Initialize scenes with their IDs
   */
  initializeScenes(sceneIds: string[]): void {
    for (const id of sceneIds) {
      this.sceneMuteState.set(id, true); // Start muted
    }
  }

  /**
   * Record a method call
   */
  recordCall(method: string, args: unknown[]): void {
    const record: EngineCallRecord = {
      method,
      args,
      timestamp: Date.now(),
    };
    this.callHistory.push(record);
    this.stepCallHistory.push(record);

    // Update state based on call
    if (method === 'activateScene' && typeof args[0] === 'string') {
      // activateScene unmutes the target scene and mutes all others
      for (const sceneId of this.sceneMuteState.keys()) {
        this.sceneMuteState.set(sceneId, sceneId !== args[0]);
      }
    } else if (method === 'setSceneMute' && typeof args[0] === 'string' && typeof args[1] === 'boolean') {
      this.sceneMuteState.set(args[0], args[1]);
    } else if (method === 'deckMute' && typeof args[0] === 'string') {
      this.deckMuteState.set(args[0] as DeckId, true);
    } else if (method === 'deckUnmute' && typeof args[0] === 'string') {
      this.deckMuteState.set(args[0] as DeckId, false);
    }
  }

  /**
   * Reset step history (call at the start of each step)
   */
  resetStepHistory(): void {
    this.stepCallHistory = [];
  }

  /**
   * Take a snapshot of current state
   */
  takeSnapshot(_stepDescription: string): StepSnapshot {
    const snapshot: StepSnapshot = {
      sceneMuteState: new Map(this.sceneMuteState),
      deckMuteState: new Map(this.deckMuteState),
      callHistory: [...this.stepCallHistory],
      deckStates: new Map(),
    };
    return snapshot;
  }

  /**
   * Check if a specific engine call was made in this step
   */
  wasCalledInStep(methodPattern: string): boolean {
    return this.stepCallHistory.some(call => {
      // Parse pattern like 'activateScene("engine-scene-a")'
      const match = methodPattern.match(/^(\w+)\("([^"]+)"\)$/);
      if (match) {
        const [, method, arg] = match;
        return call.method === method && call.args[0] === arg;
      }
      // Simple method name match
      return call.method === methodPattern;
    });
  }

  /**
   * Check if a scene is currently unmuted
   */
  isSceneUnmuted(sceneId: string): boolean {
    return !this.sceneMuteState.get(sceneId);
  }

  /**
   * Check if a deck is currently unmuted at bus level
   */
  isDeckUnmuted(deckId: DeckId): boolean {
    return !this.deckMuteState.get(deckId);
  }

  /**
   * Get all calls made in the current step
   */
  getStepCalls(): EngineCallRecord[] {
    return [...this.stepCallHistory];
  }

  /**
   * Create tracked mock engine
   */
  createTrackedMocks(): ReturnType<typeof createMockEngine> {
    return createMockEngine((method: string, args: unknown[]) => {
      this.recordCall(method, args);
    });
  }
}

// =============================================================================
// Mock Factory
// =============================================================================

function createMockEngine(onCall?: (method: string, args: unknown[]) => void) {
  const wrap = <T extends unknown[]>(method: string, returnValue: unknown) => {
    return jest.fn((...args: T) => {
      onCall?.(method, args);
      return Promise.resolve(returnValue);
    });
  };

  return {
    deckPlay: wrap<[DeckId]>('deckPlay', { ok: true }),
    deckStop: wrap<[DeckId]>('deckStop', { ok: true }),
    deckStopAll: wrap<[]>('deckStopAll', { ok: true }),
    deckMute: wrap<[DeckId]>('deckMute', { ok: true }),
    deckUnmute: wrap<[DeckId]>('deckUnmute', { ok: true }),
    deckList: wrap<[]>('deckList', {
      ok: true,
      data: {
        decks: [
          { id: 'loop-a', trackIds: ['track-a1', 'track-a2', 'track-a3', 'track-a4'] },
          { id: 'loop-b', trackIds: ['track-b1', 'track-b2', 'track-b3', 'track-b4'] },
        ],
        globalBPM: 120,
      },
    }),
    getTrackList: wrap<[]>('getTrackList', {
      ok: true,
      data: [
        { id: 'track-a1', name: 'Lead Synth' },
        { id: 'track-a2', name: 'Bass' },
        { id: 'track-a3', name: 'Pad' },
        { id: 'track-a4', name: 'Drums' },
        { id: 'track-b1', name: 'Scene C Lead' },
        { id: 'track-b2', name: 'Scene C Bass' },
        { id: 'track-b3', name: 'Scene D Pad' },
        { id: 'track-b4', name: 'Scene D Keys' },
      ],
    }),
    getSceneList: wrap<[]>('getSceneList', {
      ok: true,
      data: [
        { id: 'engine-scene-a', name: 'scene-a', trackIds: ['track-a1', 'track-a2'] },
        { id: 'engine-scene-b', name: 'scene-b', trackIds: ['track-a3', 'track-a4'] },
        { id: 'engine-scene-c', name: 'scene-c', trackIds: ['track-b1', 'track-b2'] },
        { id: 'engine-scene-d', name: 'scene-d', trackIds: ['track-b3', 'track-b4'] },
      ],
    }),
    activateScene: wrap<[string]>('activateScene', { ok: true }),
    setSceneMute: wrap<[string, boolean]>('setSceneMute', { ok: true }),
    setTrackMute: wrap<[string, boolean]>('setTrackMute', { ok: true }),
    setTrackSolo: wrap<[string, boolean]>('setTrackSolo', { ok: true }),
    clearAllSolos: wrap<[string]>('clearAllSolos', { ok: true }),
    performanceDeckStopAndReset: wrap<[]>('performanceDeckStopAndReset', { ok: true, data: { success: true } }),
    performanceDeckClearQueue: wrap<[]>('performanceDeckClearQueue', { ok: true, data: { success: true, clearedSceneId: '' } }),
  };
}

const createMockProjectBindingService = () => ({
  getSceneTracks: jest.fn((sceneId: string) => {
    if (sceneId === 'scene-a') {
      return Promise.resolve([
        { id: '1', engine_track_id: 'track-a1' },
        { id: '2', engine_track_id: 'track-a2' },
      ]);
    }
    if (sceneId === 'scene-b') {
      return Promise.resolve([
        { id: '3', engine_track_id: 'track-a3' },
        { id: '4', engine_track_id: 'track-a4' },
      ]);
    }
    if (sceneId === 'scene-c') {
      return Promise.resolve([
        { id: '5', engine_track_id: 'track-b1' },
        { id: '6', engine_track_id: 'track-b2' },
      ]);
    }
    if (sceneId === 'scene-d') {
      return Promise.resolve([
        { id: '7', engine_track_id: 'track-b3' },
        { id: '8', engine_track_id: 'track-b4' },
      ]);
    }
    return Promise.resolve([]);
  }),
  getTransitionTracks: jest.fn((_transitionId: string) => {
    return Promise.resolve([]);
  }),
  getAllTransitionTrackEngineIds: jest.fn(() => {
    return Promise.resolve([]);
  }),
  getAllSceneTrackEngineIds: jest.fn(() => {
    return Promise.resolve(['track-a1', 'track-a2', 'track-a3', 'track-a4', 'track-b1', 'track-b2', 'track-b3', 'track-b4']);
  }),
  getCurrentProject: jest.fn().mockReturnValue({
    activeSceneId: 'scene-a',
    targetSceneId: 'scene-c',
  }),
});

// =============================================================================
// Step Helper Function
// =============================================================================

/**
 * Execute an action and verify expected state
 * Logs each step for visibility in test output
 */
async function step(
  description: string,
  action: () => Promise<void>,
  expectations: StepExpectation,
  ctx: TestContext
): Promise<void> {
  ctx.stepNumber++;
  const stepLabel = `STEP ${ctx.stepNumber}`;

  console.log(`\n=== ${stepLabel}: ${description} ===`);

  // Reset step history BEFORE executing the action so we only capture this step's calls
  ctx.tracker.resetStepHistory();

  // Execute the action
  await action();

  // Take snapshot (step history already captured) - currently unused but available for debugging
  ctx.tracker.takeSnapshot(description);

  // Check playing/stopped deck states
  if (expectations.playing) {
    for (const deckId of expectations.playing) {
      const state = ctx.engine.getAllDeckStates().get(deckId);
      expect(state?.isPlaying).toBe(true);
    }
  }

  if (expectations.stopped) {
    for (const deckId of expectations.stopped) {
      const state = ctx.engine.getAllDeckStates().get(deckId);
      expect(state?.isPlaying).toBe(false);
    }
  }

  // Check scene mute states
  if (expectations.unmuted) {
    for (const sceneId of expectations.unmuted) {
      const isUnmuted = ctx.tracker.isSceneUnmuted(sceneId);
      if (!isUnmuted) {
        console.error(`Expected scene ${sceneId} to be UNMUTED but it was MUTED`);
      }
      expect(isUnmuted).toBe(true);
    }
  }

  if (expectations.muted) {
    for (const sceneId of expectations.muted) {
      const isMuted = !ctx.tracker.isSceneUnmuted(sceneId);
      if (!isMuted) {
        console.error(`Expected scene ${sceneId} to be MUTED but it was UNMUTED`);
      }
      expect(isMuted).toBe(true);
    }
  }

  // Check deck bus mute states
  if (expectations.decksUnmuted) {
    for (const deckId of expectations.decksUnmuted) {
      const isUnmuted = ctx.tracker.isDeckUnmuted(deckId);
      if (!isUnmuted) {
        console.error(`Expected deck ${deckId} to be UNMUTED but it was MUTED`);
      }
      expect(isUnmuted).toBe(true);
    }
  }

  if (expectations.decksMuted) {
    for (const deckId of expectations.decksMuted) {
      const isMuted = !ctx.tracker.isDeckUnmuted(deckId);
      if (!isMuted) {
        console.error(`Expected deck ${deckId} to be MUTED but it was UNMUTED`);
      }
      expect(isMuted).toBe(true);
    }
  }

  // Check engine calls that SHOULD have been made
  if (expectations.engineCalls) {
    for (const callPattern of expectations.engineCalls) {
      const wasCalled = ctx.tracker.wasCalledInStep(callPattern);
      if (!wasCalled) {
        console.error(`Expected engine call ${callPattern} was NOT made`);
        console.error(`Actual calls:`, ctx.tracker.getStepCalls().map(c => `${c.method}(${JSON.stringify(c.args)})`));
      }
      expect(wasCalled).toBe(true);
    }
  }

  // Check engine calls that should NOT have been made (deck independence)
  if (expectations.noEngineCalls) {
    for (const callPattern of expectations.noEngineCalls) {
      const wasCalled = ctx.tracker.wasCalledInStep(callPattern);
      if (wasCalled) {
        console.error(`Unexpected engine call ${callPattern} WAS made (deck independence violation)`);
      }
      expect(wasCalled).toBe(false);
    }
  }

  console.log(`=== ${stepLabel} PASSED: ${description} ===\n`);
}

// =============================================================================
// Test Suites
// =============================================================================

describe('Playback Sequence Tests (Step-by-Step)', () => {
  let ctx: TestContext;
  let mockEngineClient: ReturnType<typeof createMockEngine>;
  let mockProjectBindingService: ReturnType<typeof createMockProjectBindingService>;

  beforeEach(async () => {
    resetPlaybackRuleEngine();

    const tracker = new MuteStateTracker();
    mockEngineClient = tracker.createTrackedMocks();
    mockProjectBindingService = createMockProjectBindingService();

    const engine = getPlaybackRuleEngine();
    engine.initialize(
      mockEngineClient as unknown as Parameters<typeof engine.initialize>[0],
      mockProjectBindingService as unknown as Parameters<typeof engine.initialize>[1]
    );

    await engine.initializeFromProject({
      activeSceneId: 'scene-a',
      targetSceneId: 'scene-c',
    });

    ctx = {
      engine,
      tracker,
      stepNumber: 0,
    };
  });

  // ===========================================================================
  // Sequence 1: Scene Switching on loop-a
  // ===========================================================================
  describe('Sequence 1: Scene Switching on loop-a', () => {
    it('loop-a plays scene-a, switches to scene-b', async () => {
      // Step 1: Play loop-a with scene-a
      await step('Play loop-a with scene-a', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await ctx.engine.prepareForPlayback('loop-a');
        ctx.engine.syncPlayingState('loop-a', true);
      }, {
        playing: ['loop-a'],
        stopped: ['loop-b'],
        unmuted: ['engine-scene-a'],
        muted: ['engine-scene-b'],
        decksUnmuted: ['loop-a'],
        engineCalls: ['activateScene("engine-scene-a")', 'deckUnmute("loop-a")'],
      }, ctx);

      // Step 2: Switch to scene-b while playing
      await step('Switch to scene-b while playing', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-b');
      }, {
        playing: ['loop-a'],
        unmuted: ['engine-scene-b'],
        muted: ['engine-scene-a'],
        engineCalls: ['activateScene("engine-scene-b")'],
      }, ctx);

      // Step 3: Stop loop-a
      await step('Stop loop-a', async () => {
        await ctx.engine.stopDeck('loop-a');
        ctx.engine.syncPlayingState('loop-a', false);
      }, {
        stopped: ['loop-a', 'loop-b'],
        engineCalls: ['deckStop("loop-a")'],
      }, ctx);
    });
  });

  // ===========================================================================
  // Sequence 2: Deck Exclusivity (both decks share one output)
  // ===========================================================================
  describe('Sequence 2: Deck Exclusivity', () => {
    it('playing loop-a stops loop-b (one shared output)', async () => {
      // Step 1: Play loop-b (baked loop deck)
      await step('Play loop-b', async () => {
        await ctx.engine.setActiveContent('loop-b', 'scene', '1030'); // Numeric ID for cloned scene
        await ctx.engine.prepareForPlayback('loop-b');
        ctx.engine.syncPlayingState('loop-b', true);
      }, {
        playing: ['loop-b'],
        stopped: ['loop-a'],
      }, ctx);

      // Step 2: Play loop-a - loop-b is stopped and its bus muted
      await step('Play loop-a while loop-b plays', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await ctx.engine.prepareForPlayback('loop-a');
        ctx.engine.syncPlayingState('loop-a', true);
      }, {
        playing: ['loop-a'],
        stopped: ['loop-b'],
        decksUnmuted: ['loop-a'],
        engineCalls: ['deckStop("loop-b")', 'deckMute("loop-b")'],
      }, ctx);

      // Step 3: Stop loop-a - nothing is playing
      await step('Stop loop-a', async () => {
        await ctx.engine.stopDeck('loop-a');
        ctx.engine.syncPlayingState('loop-a', false);
      }, {
        stopped: ['loop-a', 'loop-b'],
      }, ctx);
    });
  });

  // ===========================================================================
  // Sequence 3: Complex Workflow
  // ===========================================================================
  describe('Sequence 3: Complex Workflow', () => {
    it('handles complex playback workflow correctly', async () => {
      // Step 1: Play loop-a with scene-a
      await step('Play loop-a with scene-a', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await ctx.engine.prepareForPlayback('loop-a');
        ctx.engine.syncPlayingState('loop-a', true);
      }, {
        playing: ['loop-a'],
        stopped: ['loop-b'],
        unmuted: ['engine-scene-a'],
        muted: ['engine-scene-b'],
        decksUnmuted: ['loop-a'],
      }, ctx);

      // Step 2: Switch scene while playing
      await step('Switch to scene-b while playing', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-b');
      }, {
        playing: ['loop-a'],
        unmuted: ['engine-scene-b'],
        muted: ['engine-scene-a'],
        engineCalls: ['activateScene("engine-scene-b")'],
      }, ctx);

      // Step 3: Stop loop-a
      await step('Stop loop-a', async () => {
        await ctx.engine.stopDeck('loop-a');
        ctx.engine.syncPlayingState('loop-a', false);
      }, {
        stopped: ['loop-a', 'loop-b'],
        engineCalls: ['deckStop("loop-a")'],
      }, ctx);

      // Step 4: Select and play on loop-b
      await step('Select and play on loop-b', async () => {
        await ctx.engine.setActiveContent('loop-b', 'scene', '1030');
        await ctx.engine.prepareForPlayback('loop-b');
        ctx.engine.syncPlayingState('loop-b', true);
      }, {
        playing: ['loop-b'],
        stopped: ['loop-a'],
        // loop-a is already stopped (no deckStop) but its bus is muted
        engineCalls: ['deckMute("loop-a")'],
        noEngineCalls: ['deckStop("loop-a")'],
      }, ctx);

      // Step 5: Stop loop-a again (idempotent check - already stopped)
      await step('Stop loop-a (idempotent)', async () => {
        await ctx.engine.stopDeck('loop-a');
      }, {
        playing: ['loop-b'],
        stopped: ['loop-a'],
        engineCalls: ['deckStop("loop-a")'],  // Call still made but state unchanged
      }, ctx);
    });
  });

  // ===========================================================================
  // Sequence 4: Audio Bleed Prevention
  // ===========================================================================
  describe('Sequence 4: Audio Bleed Prevention', () => {
    it('prevents audio bleed by not unmuting scenes when deck is not playing', async () => {
      // Step 1: Select scene WITHOUT playing - verify NOT unmuted
      await step('Select scene without playing', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-a');
        // NOTE: Not calling prepareForPlayback or syncPlayingState
      }, {
        stopped: ['loop-a', 'loop-b'],
        muted: ['engine-scene-a', 'engine-scene-b'],
        noEngineCalls: ['activateScene("engine-scene-a")'],  // CRITICAL: No activation!
      }, ctx);

      // Step 2: Consecutive A->B->A switches while stopped - verify no unmutes
      await step('Switch to scene-b while stopped', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-b');
      }, {
        stopped: ['loop-a'],
        muted: ['engine-scene-a', 'engine-scene-b'],
        noEngineCalls: ['activateScene("engine-scene-b")'],  // CRITICAL: No activation!
      }, ctx);

      await step('Switch back to scene-a while stopped', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-a');
      }, {
        stopped: ['loop-a'],
        muted: ['engine-scene-a', 'engine-scene-b'],
        noEngineCalls: ['activateScene("engine-scene-a")'],  // CRITICAL: No activation!
      }, ctx);

      // Step 3: Now play - scene should be activated
      await step('Now play loop-a', async () => {
        await ctx.engine.prepareForPlayback('loop-a');
        ctx.engine.syncPlayingState('loop-a', true);
      }, {
        playing: ['loop-a'],
        unmuted: ['engine-scene-a'],
        muted: ['engine-scene-b'],
        engineCalls: ['activateScene("engine-scene-a")'],  // NOW it should activate
      }, ctx);
    });

    it('loop-b playback does NOT unmute CUE scenes', async () => {
      // Step 1: Set scene on loop-a but don't play
      await step('Set scene on loop-a (not playing)', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-a');
      }, {
        stopped: ['loop-a', 'loop-b'],
        noEngineCalls: ['activateScene("engine-scene-a")'],
      }, ctx);

      // Step 2: Play loop-b - should NOT activate scene-a
      await step('Play loop-b', async () => {
        await ctx.engine.setActiveContent('loop-b', 'scene', '1030');
        await ctx.engine.prepareForPlayback('loop-b');
        ctx.engine.syncPlayingState('loop-b', true);
      }, {
        playing: ['loop-b'],
        stopped: ['loop-a'],
        muted: ['engine-scene-a', 'engine-scene-b'],  // CUE scenes stay muted
        noEngineCalls: ['activateScene("engine-scene-a")', 'activateScene("engine-scene-b")'],
      }, ctx);
    });
  });

  // ===========================================================================
  // Sequence 5: Edge Cases
  // ===========================================================================
  describe('Sequence 5: Edge Cases', () => {
    it('handles playing deck with no active content', async () => {
      await step('Play loop-a with no active content', async () => {
        ctx.engine.clearActiveContent('loop-a');
        await ctx.engine.prepareForPlayback('loop-a');
        ctx.engine.syncPlayingState('loop-a', true);
      }, {
        playing: ['loop-a'],
        stopped: ['loop-b'],
        decksUnmuted: ['loop-a'],
        noEngineCalls: ['activateScene("engine-scene-a")', 'activateScene("engine-scene-b")'],
      }, ctx);
    });

    it('stopAllDecks clears all states', async () => {
      await step('Play loop-b', async () => {
        await ctx.engine.setActiveContent('loop-b', 'scene', '1030');
        await ctx.engine.prepareForPlayback('loop-b');
        ctx.engine.syncPlayingState('loop-b', true);
      }, {
        playing: ['loop-b'],
        stopped: ['loop-a'],
      }, ctx);

      await step('Stop all decks', async () => {
        await ctx.engine.stopAllDecks();
      }, {
        stopped: ['loop-a', 'loop-b'],
        engineCalls: ['performanceDeckStopAndReset', 'deckStopAll'],
      }, ctx);
    });

    it('handles non-existent scene gracefully', async () => {
      await step('Set non-existent scene', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'non-existent-scene');
      }, {
        stopped: ['loop-a', 'loop-b'],
        noEngineCalls: ['activateScene("engine-scene-a")'],
      }, ctx);

      // Should still be able to play (just no scene activation)
      await step('Play with non-existent scene', async () => {
        await ctx.engine.prepareForPlayback('loop-a');
        ctx.engine.syncPlayingState('loop-a', true);
      }, {
        playing: ['loop-a'],
        decksUnmuted: ['loop-a'],
      }, ctx);
    });
  });

  // ===========================================================================
  // Sequence 6: Scene Switching While Playing
  // ===========================================================================
  describe('Sequence 6: Scene Switching While Playing', () => {
    it('activates new scene immediately when deck is playing', async () => {
      // Step 1: Start playing loop-a with scene-a
      await step('Play loop-a with scene-a', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await ctx.engine.prepareForPlayback('loop-a');
        ctx.engine.syncPlayingState('loop-a', true);
      }, {
        playing: ['loop-a'],
        unmuted: ['engine-scene-a'],
        muted: ['engine-scene-b'],
        engineCalls: ['activateScene("engine-scene-a")'],
      }, ctx);

      // Step 2: Switch to scene-b while playing - should immediately activate
      await step('Switch to scene-b while playing', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-b');
      }, {
        playing: ['loop-a'],
        unmuted: ['engine-scene-b'],
        muted: ['engine-scene-a'],
        engineCalls: ['activateScene("engine-scene-b")'],
      }, ctx);

      // Step 3: Switch back to scene-a
      await step('Switch back to scene-a', async () => {
        await ctx.engine.setActiveContent('loop-a', 'scene', 'scene-a');
      }, {
        playing: ['loop-a'],
        unmuted: ['engine-scene-a'],
        muted: ['engine-scene-b'],
        engineCalls: ['activateScene("engine-scene-a")'],
      }, ctx);
    });
  });
});
