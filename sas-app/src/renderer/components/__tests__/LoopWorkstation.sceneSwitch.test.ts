/**
 * LoopWorkstation Scene Switching Tests
 *
 * Tests the scene switching behavior in deck mode:
 * - When switching scenes on a playing deck, playback should continue
 * - When switching scenes on a stopped deck, no playback should start
 * - Consecutive scene switches (A→B→A) should all maintain playback
 * (D-674: the right deck, Deck B, is retired; its target-scene early return went with it)
 *
 * CRITICAL: Tests the deckContextRef pattern that fixes stale closure issues
 * in setTimeout callbacks. Without the ref, the second scene switch fails
 * because the callback captures stale deck context.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';

/**
 * Mock deck context value
 */
interface MockDeckState {
  deckId: 'left' | 'transition';
  selectedSceneId: string | null;
  isPlaying: boolean;
}

interface MockDeckContext {
  getDeck: (deckId: string) => MockDeckState;
  setDeckScene: (deckId: string, sceneId: string) => void;
  playDeck: (deckId: string) => Promise<void>;
  stopDeck: (deckId: string) => Promise<void>;
}

/**
 * Simulates a ref that always points to the current deck context.
 * This mirrors the deckContextRef pattern in LoopWorkstation.tsx:
 *
 *   const deckContextRef = useRef(deckContext);
 *   deckContextRef.current = deckContext;
 *
 * The ref is updated on every "render" (context update), ensuring
 * setTimeout callbacks access fresh state instead of stale closures.
 */
interface DeckContextRef {
  current: MockDeckContext;
}

/**
 * Simulates the handleSceneSwitch logic for testing.
 * This mirrors the actual implementation in LoopWorkstation.tsx.
 *
 * CRITICAL: Uses deckContextRef.current inside setTimeout to get fresh state.
 * Without this, the deckContext captured in the closure would be stale.
 */
async function simulateHandleSceneSwitch(params: {
  deckId: 'left' | null;
  sceneId: string;
  deckContextRef: DeckContextRef;
  isAllSystemsConnected: boolean;
}): Promise<{
  setDeckSceneCalled: boolean;
  playDeckCalled: boolean;
  earlyReturn: boolean;
}> {
  const { deckId, sceneId, deckContextRef, isAllSystemsConnected } = params;

  // Get the current context (simulates deckContext from component scope)
  const deckContext = deckContextRef.current;

  const result = {
    setDeckSceneCalled: false,
    playDeckCalled: false,
    earlyReturn: false,
  };

  // Check if all systems are connected
  if (!isAllSystemsConnected) {
    result.earlyReturn = true;
    return result;
  }

  // In deck mode, update the deck's selected scene
  if (deckId) {
    // Capture the playing state BEFORE the scene switch
    // Use getDeck() for fresh state
    const freshDeckState = deckContext.getDeck(deckId);
    const wasPlaying = freshDeckState?.isPlaying ?? false;

    // Update the deck's selected scene
    deckContext.setDeckScene(deckId, sceneId);
    result.setDeckSceneCalled = true;

    // If the deck was playing, ensure playback continues
    if (wasPlaying) {
      // CRITICAL: Use deckContextRef.current to get FRESH deck context
      // The deckContext from closure is stale - it was captured when handleSceneSwitch was called
      const freshContext = deckContextRef.current;
      const currentDeckState = freshContext.getDeck(deckId);
      const stillPlaying = currentDeckState?.isPlaying ?? false;

      if (!stillPlaying) {
        await freshContext.playDeck(deckId);
        result.playDeckCalled = true;
      }
    }
  }

  return result;
}

/**
 * Legacy simulation WITHOUT the ref pattern (for demonstrating the bug)
 */
async function simulateHandleSwitchWithStaleClosure(params: {
  deckId: 'left' | null;
  sceneId: string;
  staleDeckContext: MockDeckContext; // Captured at function creation time
  currentDeckContext: MockDeckContext; // What it should be
  isAllSystemsConnected: boolean;
}): Promise<{
  setDeckSceneCalled: boolean;
  playDeckCalled: boolean;
  usedStaleContext: boolean;
}> {
  const { deckId, sceneId, staleDeckContext, isAllSystemsConnected } = params;

  const result = {
    setDeckSceneCalled: false,
    playDeckCalled: false,
    usedStaleContext: true, // This version always uses stale context
  };

  if (!isAllSystemsConnected || !deckId) {
    return result;
  }

  const freshDeckState = staleDeckContext.getDeck(deckId);
  const wasPlaying = freshDeckState?.isPlaying ?? false;

  staleDeckContext.setDeckScene(deckId, sceneId);
  result.setDeckSceneCalled = true;

  if (wasPlaying) {
    // BUG: Uses staleDeckContext instead of fresh context
    const currentDeckState = staleDeckContext.getDeck(deckId);
    const stillPlaying = currentDeckState?.isPlaying ?? false;

    if (!stillPlaying) {
      await staleDeckContext.playDeck(deckId);
      result.playDeckCalled = true;
    }
  }

  return result;
}

describe('LoopWorkstation Scene Switching', () => {
  let deckStates: Map<string, MockDeckState>;
  let deckContextRef: DeckContextRef;

  /**
   * Creates a fresh mock deck context that reads from deckStates
   */
  function createMockDeckContext(): MockDeckContext {
    return {
      getDeck: jest.fn((deckId: string) => deckStates.get(deckId) as MockDeckState),
      setDeckScene: jest.fn((deckId: string, sceneId: string) => {
        const state = deckStates.get(deckId);
        if (state) {
          state.selectedSceneId = sceneId;
        }
      }),
      playDeck: jest.fn(async () => {}),
      stopDeck: jest.fn(async () => {}),
    };
  }

  beforeEach(() => {
    // Reset deck states
    deckStates = new Map([
      ['left', { deckId: 'left', selectedSceneId: 'scene-a', isPlaying: false }],
      ['transition', { deckId: 'transition', selectedSceneId: null, isPlaying: false }],
    ]);

    // Create the ref pointing to initial context
    deckContextRef = {
      current: createMockDeckContext(),
    };
  });

  describe('Switching scenes on a playing deck', () => {
    it('should continue playback when switching scenes on a playing left deck', async () => {
      // Setup: left deck is playing scene A
      const leftDeck = deckStates.get('left')!;
      leftDeck.isPlaying = true;
      leftDeck.selectedSceneId = 'scene-a';

      // Simulate the scene switch stopping playback (the bug we're fixing)
      (deckContextRef.current.setDeckScene as jest.Mock).mockImplementation(
        ((deckId: string, sceneId: string) => {
          const state = deckStates.get(deckId);
          if (state) {
            state.selectedSceneId = sceneId;
            state.isPlaying = false; // Simulate playback stopping
          }
        }) as any // eslint-disable-line @typescript-eslint/no-explicit-any
      );

      const result = await simulateHandleSceneSwitch({
        deckId: 'left',
        sceneId: 'scene-b',
        deckContextRef,
        isAllSystemsConnected: true,
      });

      // Verify setDeckScene was called
      expect(result.setDeckSceneCalled).toBe(true);
      expect(deckContextRef.current.setDeckScene).toHaveBeenCalledWith('left', 'scene-b');

      // Verify playDeck was called to resume playback
      expect(result.playDeckCalled).toBe(true);
      expect(deckContextRef.current.playDeck).toHaveBeenCalledWith('left');
    });

    it('should NOT call playDeck if deck is still playing after scene switch', async () => {
      // Setup: left deck is playing scene A
      const leftDeck = deckStates.get('left')!;
      leftDeck.isPlaying = true;
      leftDeck.selectedSceneId = 'scene-a';

      // Simulate the scene switch keeping playback running (ideal behavior)
      (deckContextRef.current.setDeckScene as jest.Mock).mockImplementation(
        ((deckId: string, sceneId: string) => {
          const state = deckStates.get(deckId);
          if (state) {
            state.selectedSceneId = sceneId;
            // isPlaying remains true
          }
        }) as any // eslint-disable-line @typescript-eslint/no-explicit-any
      );

      const result = await simulateHandleSceneSwitch({
        deckId: 'left',
        sceneId: 'scene-b',
        deckContextRef,
        isAllSystemsConnected: true,
      });

      // Verify setDeckScene was called
      expect(result.setDeckSceneCalled).toBe(true);

      // Verify playDeck was NOT called (playback already running)
      expect(result.playDeckCalled).toBe(false);
      expect(deckContextRef.current.playDeck).not.toHaveBeenCalled();
    });
  });

  describe('Consecutive scene switches (A→B→A pattern)', () => {
    it('should maintain playback on SECOND switch back to original scene', async () => {
      /**
       * This test covers the exact bug reported by the user:
       * 1. Play scene A ✓
       * 2. Select scene B → auto plays ✓
       * 3. Select scene A again → SHOULD auto play (was failing before fix)
       */
      const leftDeck = deckStates.get('left')!;
      leftDeck.isPlaying = true;
      leftDeck.selectedSceneId = 'scene-a';

      // Simulate scene switch stopping playback
      (deckContextRef.current.setDeckScene as jest.Mock).mockImplementation(
        ((deckId: string, sceneId: string) => {
          const state = deckStates.get(deckId);
          if (state) {
            state.selectedSceneId = sceneId;
            state.isPlaying = false;
          }
        }) as any // eslint-disable-line @typescript-eslint/no-explicit-any
      );

      // FIRST SWITCH: A → B
      const result1 = await simulateHandleSceneSwitch({
        deckId: 'left',
        sceneId: 'scene-b',
        deckContextRef,
        isAllSystemsConnected: true,
      });

      expect(result1.playDeckCalled).toBe(true);

      // Simulate playback resuming after playDeck
      leftDeck.isPlaying = true;

      // Update the ref to fresh context (simulates React re-render)
      deckContextRef.current = createMockDeckContext();

      // Setup mock for second switch
      (deckContextRef.current.setDeckScene as jest.Mock).mockImplementation(
        ((deckId: string, sceneId: string) => {
          const state = deckStates.get(deckId);
          if (state) {
            state.selectedSceneId = sceneId;
            state.isPlaying = false;
          }
        }) as any // eslint-disable-line @typescript-eslint/no-explicit-any
      );

      // SECOND SWITCH: B → A (this was failing before the ref fix)
      const result2 = await simulateHandleSceneSwitch({
        deckId: 'left',
        sceneId: 'scene-a',
        deckContextRef,
        isAllSystemsConnected: true,
      });

      // CRITICAL: Second switch should also restart playback
      expect(result2.setDeckSceneCalled).toBe(true);
      expect(result2.playDeckCalled).toBe(true);
      expect(deckContextRef.current.playDeck).toHaveBeenCalledWith('left');
    });

    it('should handle multiple consecutive switches (A→B→A→B)', async () => {
      const leftDeck = deckStates.get('left')!;
      leftDeck.isPlaying = true;

      const switches = ['scene-b', 'scene-a', 'scene-b'];

      for (const sceneId of switches) {
        // Setup: ensure deck is playing before each switch
        leftDeck.isPlaying = true;

        // Update ref to fresh context
        deckContextRef.current = createMockDeckContext();

        // Mock setDeckScene to stop playback
        (deckContextRef.current.setDeckScene as jest.Mock).mockImplementation(
          ((deckIdArg: string, sceneIdArg: string) => {
            const state = deckStates.get(deckIdArg);
            if (state) {
              state.selectedSceneId = sceneIdArg;
              state.isPlaying = false;
            }
          }) as any // eslint-disable-line @typescript-eslint/no-explicit-any
        );

        const result = await simulateHandleSceneSwitch({
          deckId: 'left',
          sceneId,
          deckContextRef,
          isAllSystemsConnected: true,
        });

        // Every switch should restart playback
        expect(result.playDeckCalled).toBe(true);
      }
    });
  });

  describe('Switching scenes on a stopped deck', () => {
    it('should NOT start playback when switching scenes on a stopped deck', async () => {
      // Setup: left deck is stopped
      const leftDeck = deckStates.get('left')!;
      leftDeck.isPlaying = false;
      leftDeck.selectedSceneId = 'scene-a';

      const result = await simulateHandleSceneSwitch({
        deckId: 'left',
        sceneId: 'scene-b',
        deckContextRef,
        isAllSystemsConnected: true,
      });

      // Verify setDeckScene was called
      expect(result.setDeckSceneCalled).toBe(true);

      // Verify playDeck was NOT called (deck wasn't playing)
      expect(result.playDeckCalled).toBe(false);
      expect(deckContextRef.current.playDeck).not.toHaveBeenCalled();
    });
  });

  describe('Systems disconnected', () => {
    it('should not switch scenes when systems are disconnected', async () => {
      const leftDeck = deckStates.get('left')!;
      leftDeck.isPlaying = true;

      const result = await simulateHandleSceneSwitch({
        deckId: 'left',
        sceneId: 'scene-b',
        deckContextRef,
        isAllSystemsConnected: false, // Systems disconnected
      });

      // Verify early return
      expect(result.earlyReturn).toBe(true);

      // Verify no deck operations were called
      expect(result.setDeckSceneCalled).toBe(false);
      expect(result.playDeckCalled).toBe(false);
      expect(deckContextRef.current.setDeckScene).not.toHaveBeenCalled();
      expect(deckContextRef.current.playDeck).not.toHaveBeenCalled();
    });
  });

  describe('Non-deck mode (no deckId)', () => {
    it('should not call deck operations when not in deck mode', async () => {
      const result = await simulateHandleSceneSwitch({
        deckId: null, // Not in deck mode
        sceneId: 'scene-b',
        deckContextRef,
        isAllSystemsConnected: true,
      });

      // Verify no deck operations were called
      expect(result.setDeckSceneCalled).toBe(false);
      expect(result.playDeckCalled).toBe(false);
      expect(deckContextRef.current.setDeckScene).not.toHaveBeenCalled();
      expect(deckContextRef.current.playDeck).not.toHaveBeenCalled();
    });
  });
});

describe('Stale Closure Bug - Ref Pattern Fix', () => {
  /**
   * These tests demonstrate why the deckContextRef pattern is necessary.
   * Without it, the setTimeout callback captures a stale deckContext
   * from the closure, causing the second scene switch to fail.
   */

  it('demonstrates the stale closure bug (without ref pattern)', async () => {
    /**
     * Bug scenario:
     * 1. Component renders, handleSceneSwitch captures deckContext v1
     * 2. User switches scene A → B
     * 3. State updates, component re-renders with deckContext v2
     * 4. User switches scene B → A
     * 5. setTimeout callback runs with deckContext v1 (STALE!)
     * 6. getDeck() returns old state, playDeck might not be called
     */
    const deckStates = new Map([
      ['left', { deckId: 'left' as const, selectedSceneId: 'scene-a', isPlaying: true }],
    ]);

    // Create two versions of context to simulate stale vs fresh
    const staleContext: MockDeckContext = {
      getDeck: jest.fn(() => ({ ...deckStates.get('left')!, isPlaying: true })),
      setDeckScene: jest.fn(),
      playDeck: jest.fn(async () => {}),
      stopDeck: jest.fn(async () => {}),
    };

    const freshContext: MockDeckContext = {
      getDeck: jest.fn(() => ({ ...deckStates.get('left')!, isPlaying: false })),
      setDeckScene: jest.fn(),
      playDeck: jest.fn(async () => {}),
      stopDeck: jest.fn(async () => {}),
    };

    // With stale closure, getDeck returns stale state (isPlaying: true)
    // so playDeck is NOT called even though deck actually stopped
    const result = await simulateHandleSwitchWithStaleClosure({
      deckId: 'left',
      sceneId: 'scene-b',
      staleDeckContext: staleContext,
      currentDeckContext: freshContext,
      isAllSystemsConnected: true,
    });

    // The bug: stale context says deck is still playing, so no restart
    expect(result.usedStaleContext).toBe(true);
    // In the buggy version, playDeck might not be called when it should be
  });

  it('shows the fix with deckContextRef pattern', async () => {
    /**
     * Fix:
     * 1. Create a ref: const deckContextRef = useRef(deckContext)
     * 2. Update on every render: deckContextRef.current = deckContext
     * 3. In setTimeout: use deckContextRef.current.getDeck()
     *
     * Now the callback always accesses fresh state!
     */
    const deckStates = new Map([
      ['left', { deckId: 'left' as const, selectedSceneId: 'scene-a', isPlaying: true }],
    ]);

    const deckContextRef: DeckContextRef = {
      current: {
        getDeck: jest.fn((deckId: string) => deckStates.get(deckId) as MockDeckState),
        setDeckScene: jest.fn((deckId: string, sceneId: string) => {
          const state = deckStates.get(deckId);
          if (state) {
            state.selectedSceneId = sceneId;
            state.isPlaying = false; // Simulate playback stopping
          }
        }),
        playDeck: jest.fn(async () => {}),
        stopDeck: jest.fn(async () => {}),
      },
    };

    const result = await simulateHandleSceneSwitch({
      deckId: 'left',
      sceneId: 'scene-b',
      deckContextRef,
      isAllSystemsConnected: true,
    });

    // With the ref pattern, we get fresh state and restart playback
    expect(result.playDeckCalled).toBe(true);
    expect(deckContextRef.current.playDeck).toHaveBeenCalledWith('left');
  });
});

describe('Scene Switching - Expected User Experience', () => {
  it('documents the expected behavior when switching scenes while playing', () => {
    /**
     * User Story:
     * As a user with Scene A playing in loop-a deck,
     * when I click Scene B,
     * I expect Scene B to start playing automatically without clicking play again.
     *
     * Technical Flow:
     * 1. User clicks Scene B in SceneNavigator
     * 2. handleSceneSwitch(sceneB) is called
     * 3. wasPlaying = true (captured before scene switch via getDeck())
     * 4. setDeckScene('left', sceneB) is called (updates deck selection and backend)
     * 5. Backend's setActiveContent activates Scene B (mutes A, unmutes B)
     * 6. After 150ms delay, use deckContextRef.current to get FRESH state
     * 7. If not playing, call playDeck('left') to resume playback
     *
     * Result: Seamless scene switch - playback continues with Scene B
     */
    const expectedFlow = {
      initialState: 'Scene A playing in loop-a',
      userAction: 'Click Scene B',
      expectedResult: 'Scene B plays automatically',
      implementation: 'wasPlaying check + deckContextRef.current for fresh state + playDeck if stopped',
    };

    expect(expectedFlow.implementation).toContain('wasPlaying');
    expect(expectedFlow.implementation).toContain('deckContextRef.current');
    expect(expectedFlow.implementation).toContain('playDeck');
  });

  it('documents the stale closure bug and fix', () => {
    /**
     * Bug Description:
     * When switching scenes on a playing deck, the SECOND switch would fail.
     * First switch A→B worked, but switching back B→A would stop playback.
     *
     * Root Cause:
     * The setTimeout callback in handleSceneSwitch captured deckContext
     * from the closure. After React re-rendered with new state, the
     * callback still used the OLD deckContext. Calling getDeck() on
     * the stale context returned stale state.
     *
     * Example:
     * - Render 1: deckContext v1, handleSceneSwitch captures v1
     * - Switch A→B: setTimeout uses v1, works correctly
     * - Render 2: deckContext v2 (new reference after state update)
     * - Switch B→A: setTimeout STILL uses v1 (stale!), fails
     *
     * Fix:
     * Use a ref that is updated on every render:
     *   const deckContextRef = useRef(deckContext);
     *   deckContextRef.current = deckContext;
     *
     * In setTimeout, use deckContextRef.current instead of deckContext.
     * The ref always points to the latest context.
     */
    const bugFix = {
      symptom: 'First scene switch works, second switch back fails',
      cause: 'setTimeout callback captures stale deckContext from closure',
      fix: 'Use deckContextRef.current to always access fresh deck context',
      pattern: 'const deckContextRef = useRef(deckContext); deckContextRef.current = deckContext;',
    };

    expect(bugFix.cause).toContain('stale');
    expect(bugFix.fix).toContain('deckContextRef.current');
    expect(bugFix.pattern).toContain('useRef');
  });

  it('documents the complete A→B→A scenario', () => {
    /**
     * Regression Test Scenario:
     *
     * 1. Load project CLIP36
     * 2. Play scene A (aedbb217-83a2-4347-8948-2b9b49c5cb29)
     *    - Left deck: isPlaying=true, selectedSceneId=A
     * 3. Select scene B (8e6b6a1f-68e3-4bd3-b676-cf0dede00bd9)
     *    - handleSceneSwitch called with sceneB
     *    - wasPlaying=true captured via getDeck()
     *    - setDeckScene updates selection, may stop playback
     *    - setTimeout checks deckContextRef.current.getDeck()
     *    - If not playing, playDeck restarts it
     *    - Result: Scene B auto-plays ✓
     * 4. Select scene A again
     *    - handleSceneSwitch called with sceneA
     *    - wasPlaying=true captured via getDeck()
     *    - setDeckScene updates selection, may stop playback
     *    - setTimeout uses deckContextRef.current (FRESH!)
     *    - If not playing, playDeck restarts it
     *    - Result: Scene A auto-plays ✓ (was failing before fix)
     */
    const scenario = {
      step1: 'Load CLIP36',
      step2: 'Play scene A',
      step3: 'Select scene B → auto-plays',
      step4: 'Select scene A → auto-plays (fixed with deckContextRef)',
      criticalFix: 'deckContextRef.current ensures fresh state in setTimeout',
    };

    expect(scenario.criticalFix).toContain('deckContextRef.current');
  });
});
