/**
 * Tests for performance deck (loop-b) behavior in deck:play
 *
 * Core Rules:
 * 1. Performance deck (loop-b) plays CLONES of scenes, not originals
 * 2. When playing loop-b with a scene that loop-a is playing:
 *    - Stop loop-a's deck clock
 *    - MUTE the original scene's tracks on loop-a
 *    - The clone plays on loop-b with its own routing (channels 3-4)
 * 3. loop-a and loop-b CAN play simultaneously if playing DIFFERENT scenes
 *
 * Channel Routing:
 *   - loop-a (cue deck): channels 1-2
 *   - loop-b (performance deck): channels 3-4
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import type { Mock } from 'jest-mock';

// Mock types
interface MockEngine {
  deckStop: Mock<(deckId: string) => Promise<{ ok: boolean }>>;
  deckPlay: Mock<() => Promise<{ ok: boolean }>>;
  setSceneMute: Mock<(sceneId: string, muted: boolean) => Promise<{ ok: boolean }>>;
  transportIsGraphReady: Mock<() => Promise<{ ok: boolean; data?: { graphReady: boolean } }>>;
  transportPlay: Mock<() => Promise<{ ok: boolean }>>;
  transportGetState: Mock<() => Promise<{
    ok: boolean;
    data?: { isPlaying: boolean; position: number };
  }>>;
}

interface MockPlaybackRuleEngine {
  getActiveContent: Mock<(deckId: string) => { contentId: string | null; contentType: string | null } | null>;
  getAllDeckStates: Mock<() => Map<string, { isPlaying: boolean }>>;
  syncPlayingState: Mock<(deckId: string, isPlaying: boolean) => void>;
  setActiveContent: Mock<(deckId: string, contentType: string, contentId: string) => Promise<void>>;
  prepareForPlayback: Mock<(deckId: string) => Promise<{ success: boolean }>>;
}

interface MockDeckAssignmentService {
  getActiveAssignment: Mock<(projectId: string, deckId: string) => { sourceSceneId: string; engineFolderId: string } | null>;
}

interface MockProjectBindingService {
  getCurrentProject: Mock<() => { id: string } | null>;
}

// Create mocks
const createMockEngine = (): MockEngine => ({
  deckStop: jest.fn<(deckId: string) => Promise<{ ok: boolean }>>(),
  deckPlay: jest.fn<() => Promise<{ ok: boolean }>>(),
  setSceneMute: jest.fn<(sceneId: string, muted: boolean) => Promise<{ ok: boolean }>>(),
  transportIsGraphReady: jest.fn<() => Promise<{ ok: boolean; data?: { graphReady: boolean } }>>(),
  transportPlay: jest.fn<() => Promise<{ ok: boolean }>>(),
  transportGetState: jest.fn<() => Promise<{ ok: boolean; data?: { isPlaying: boolean; position: number } }>>(),
});

const createMockPlaybackRuleEngine = (): MockPlaybackRuleEngine => ({
  getActiveContent: jest.fn<(deckId: string) => { contentId: string | null; contentType: string | null } | null>(),
  getAllDeckStates: jest.fn<() => Map<string, { isPlaying: boolean }>>(),
  syncPlayingState: jest.fn<(deckId: string, isPlaying: boolean) => void>(),
  setActiveContent: jest.fn<(deckId: string, contentType: string, contentId: string) => Promise<void>>(),
  prepareForPlayback: jest.fn<(deckId: string) => Promise<{ success: boolean }>>(),
});

const createMockDeckAssignmentService = (): MockDeckAssignmentService => ({
  getActiveAssignment: jest.fn<(projectId: string, deckId: string) => { sourceSceneId: string; engineFolderId: string } | null>(),
});

const createMockProjectBindingService = (): MockProjectBindingService => ({
  getCurrentProject: jest.fn<() => { id: string } | null>(),
});

/**
 * Simulate the performance deck stop logic from deck:play handler in ipc.ts
 * This mirrors the implementation that stops loop-a when loop-b plays the same scene
 */
async function simulatePerformanceDeckStopLogic(
  deckId: string,
  engine: MockEngine,
  ruleEngine: MockPlaybackRuleEngine,
  projectBindingService: MockProjectBindingService,
  deckAssignmentService: MockDeckAssignmentService
): Promise<{ stoppedLoopA: boolean; mutedScene: string | null }> {
  const result = { stoppedLoopA: false, mutedScene: null as string | null };

  if (deckId !== 'loop-b') {
    return result;
  }

  const project = projectBindingService.getCurrentProject();
  if (!project) {
    return result;
  }

  const loopBAssignment = deckAssignmentService.getActiveAssignment(project.id, 'loop-b');
  if (!loopBAssignment?.sourceSceneId) {
    return result;
  }

  // Check if loop-a is playing the same scene
  const loopAContent = ruleEngine.getActiveContent('loop-a');
  const loopAState = ruleEngine.getAllDeckStates().get('loop-a');

  if (loopAState?.isPlaying && loopAContent?.contentId === loopBAssignment.sourceSceneId) {
    // Stop loop-a deck
    await engine.deckStop('loop-a');
    ruleEngine.syncPlayingState('loop-a', false);
    result.stoppedLoopA = true;

    // CRITICAL: Also mute the scene's tracks on loop-a
    await engine.setSceneMute(loopBAssignment.sourceSceneId, true);
    result.mutedScene = loopBAssignment.sourceSceneId;
  }

  return result;
}

describe('Performance Deck (loop-b) Behavior', () => {
  let mockEngine: MockEngine;
  let mockRuleEngine: MockPlaybackRuleEngine;
  let mockProjectBindingService: MockProjectBindingService;
  let mockDeckAssignmentService: MockDeckAssignmentService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockEngine = createMockEngine();
    mockRuleEngine = createMockPlaybackRuleEngine();
    mockProjectBindingService = createMockProjectBindingService();
    mockDeckAssignmentService = createMockDeckAssignmentService();

    // Default mock responses
    mockEngine.deckStop.mockResolvedValue({ ok: true });
    mockEngine.deckPlay.mockResolvedValue({ ok: true });
    mockEngine.setSceneMute.mockResolvedValue({ ok: true });
    mockEngine.transportIsGraphReady.mockResolvedValue({ ok: true, data: { graphReady: true } });
    mockEngine.transportPlay.mockResolvedValue({ ok: true });
    mockEngine.transportGetState.mockResolvedValue({
      ok: true,
      data: { isPlaying: true, position: 0.5 },
    });
    mockRuleEngine.prepareForPlayback.mockResolvedValue({ success: true });
    mockRuleEngine.setActiveContent.mockResolvedValue(undefined);
  });

  describe('when loop-a is playing the same scene as loop-b clone', () => {
    const sceneId = 'scene-123';
    const projectId = 'project-456';

    beforeEach(() => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: projectId });
      mockDeckAssignmentService.getActiveAssignment.mockReturnValue({
        sourceSceneId: sceneId,
        engineFolderId: 'clone-789',
      });
      mockRuleEngine.getActiveContent.mockReturnValue({
        contentId: sceneId,
        contentType: 'scene',
      });
      mockRuleEngine.getAllDeckStates.mockReturnValue(
        new Map([
          ['loop-a', { isPlaying: true }],
          ['loop-b', { isPlaying: false }],
        ])
      );
    });

    it('should stop loop-a deck when playing loop-b with same scene', async () => {
      const result = await simulatePerformanceDeckStopLogic(
        'loop-b',
        mockEngine,
        mockRuleEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.stoppedLoopA).toBe(true);
      expect(mockEngine.deckStop).toHaveBeenCalledWith('loop-a');
      expect(mockRuleEngine.syncPlayingState).toHaveBeenCalledWith('loop-a', false);
    });

    it('should mute the original scene tracks when playing loop-b', async () => {
      const result = await simulatePerformanceDeckStopLogic(
        'loop-b',
        mockEngine,
        mockRuleEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.mutedScene).toBe(sceneId);
      expect(mockEngine.setSceneMute).toHaveBeenCalledWith(sceneId, true);
    });

    it('should stop AND mute in the correct order', async () => {
      const callOrder: string[] = [];
      mockEngine.deckStop.mockImplementation(async () => {
        callOrder.push('deckStop');
        return { ok: true };
      });
      mockEngine.setSceneMute.mockImplementation(async () => {
        callOrder.push('setSceneMute');
        return { ok: true };
      });

      await simulatePerformanceDeckStopLogic(
        'loop-b',
        mockEngine,
        mockRuleEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(callOrder).toEqual(['deckStop', 'setSceneMute']);
    });
  });

  describe('when loop-a is NOT playing', () => {
    const sceneId = 'scene-123';
    const projectId = 'project-456';

    beforeEach(() => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: projectId });
      mockDeckAssignmentService.getActiveAssignment.mockReturnValue({
        sourceSceneId: sceneId,
        engineFolderId: 'clone-789',
      });
      mockRuleEngine.getActiveContent.mockReturnValue({
        contentId: sceneId,
        contentType: 'scene',
      });
      mockRuleEngine.getAllDeckStates.mockReturnValue(
        new Map([
          ['loop-a', { isPlaying: false }],  // NOT playing
          ['loop-b', { isPlaying: false }],
        ])
      );
    });

    it('should NOT stop or mute when loop-a is not playing', async () => {
      const result = await simulatePerformanceDeckStopLogic(
        'loop-b',
        mockEngine,
        mockRuleEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.stoppedLoopA).toBe(false);
      expect(result.mutedScene).toBeNull();
      expect(mockEngine.deckStop).not.toHaveBeenCalled();
      expect(mockEngine.setSceneMute).not.toHaveBeenCalled();
    });
  });

  describe('when loop-a is playing a DIFFERENT scene', () => {
    const loopASceneId = 'scene-111';
    const loopBSceneId = 'scene-222';
    const projectId = 'project-456';

    beforeEach(() => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: projectId });
      mockDeckAssignmentService.getActiveAssignment.mockReturnValue({
        sourceSceneId: loopBSceneId,  // Different scene
        engineFolderId: 'clone-789',
      });
      mockRuleEngine.getActiveContent.mockReturnValue({
        contentId: loopASceneId,  // Different scene
        contentType: 'scene',
      });
      mockRuleEngine.getAllDeckStates.mockReturnValue(
        new Map([
          ['loop-a', { isPlaying: true }],
          ['loop-b', { isPlaying: false }],
        ])
      );
    });

    it('should NOT stop or mute when playing different scenes', async () => {
      const result = await simulatePerformanceDeckStopLogic(
        'loop-b',
        mockEngine,
        mockRuleEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.stoppedLoopA).toBe(false);
      expect(result.mutedScene).toBeNull();
      expect(mockEngine.deckStop).not.toHaveBeenCalled();
      expect(mockEngine.setSceneMute).not.toHaveBeenCalled();
    });
  });

  describe('when playing loop-a (not loop-b)', () => {
    it('should NOT trigger performance deck stop logic', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: 'project-123' });

      const result = await simulatePerformanceDeckStopLogic(
        'loop-a',  // Playing loop-a, not loop-b
        mockEngine,
        mockRuleEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.stoppedLoopA).toBe(false);
      expect(result.mutedScene).toBeNull();
      expect(mockDeckAssignmentService.getActiveAssignment).not.toHaveBeenCalled();
    });
  });

  describe('when no project is bound', () => {
    it('should NOT stop or mute when no project', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);

      const result = await simulatePerformanceDeckStopLogic(
        'loop-b',
        mockEngine,
        mockRuleEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.stoppedLoopA).toBe(false);
      expect(result.mutedScene).toBeNull();
      expect(mockEngine.deckStop).not.toHaveBeenCalled();
    });
  });

  describe('when no loop-b assignment exists', () => {
    it('should NOT stop or mute when no assignment', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: 'project-123' });
      mockDeckAssignmentService.getActiveAssignment.mockReturnValue(null);

      const result = await simulatePerformanceDeckStopLogic(
        'loop-b',
        mockEngine,
        mockRuleEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.stoppedLoopA).toBe(false);
      expect(result.mutedScene).toBeNull();
      expect(mockEngine.deckStop).not.toHaveBeenCalled();
    });
  });

  describe('when loop-a has no active content', () => {
    const sceneId = 'scene-123';
    const projectId = 'project-456';

    beforeEach(() => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: projectId });
      mockDeckAssignmentService.getActiveAssignment.mockReturnValue({
        sourceSceneId: sceneId,
        engineFolderId: 'clone-789',
      });
      mockRuleEngine.getActiveContent.mockReturnValue(null);  // No active content
      mockRuleEngine.getAllDeckStates.mockReturnValue(
        new Map([
          ['loop-a', { isPlaying: true }],
          ['loop-b', { isPlaying: false }],
        ])
      );
    });

    it('should NOT stop or mute when loop-a has no active content', async () => {
      const result = await simulatePerformanceDeckStopLogic(
        'loop-b',
        mockEngine,
        mockRuleEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.stoppedLoopA).toBe(false);
      expect(result.mutedScene).toBeNull();
      expect(mockEngine.deckStop).not.toHaveBeenCalled();
    });
  });
});

/**
 * Tests for deck stop muting behavior
 *
 * Core Rule: When stopping a deck, we must MUTE the scene's audio tracks,
 * not just stop the deck clock. This is because deckStop() only stops
 * the deck clock, but the transport may still be running (for another deck).
 */
describe('Deck Stop Muting Behavior', () => {
  let mockEngine: MockEngine;
  let mockRuleEngine: MockPlaybackRuleEngine;

  beforeEach(() => {
    jest.clearAllMocks();
    mockEngine = createMockEngine();
    mockRuleEngine = createMockPlaybackRuleEngine();

    // Default mock responses
    mockEngine.deckStop.mockResolvedValue({ ok: true });
    mockEngine.setSceneMute.mockResolvedValue({ ok: true });
  });

  /**
   * Simulate the deck stop muting logic from deck:stop handler in ipc.ts
   */
  async function simulateDeckStopMuting(
    deckId: string,
    engine: MockEngine,
    ruleEngine: MockPlaybackRuleEngine
  ): Promise<{ mutedScene: string | null }> {
    const result = { mutedScene: null as string | null };

    // First, stop the deck
    await engine.deckStop(deckId);

    // Then mute the active scene (if any) - applies to all decks
    if (deckId === 'loop-a' || deckId === 'loop-b') {
      const activeContent = ruleEngine.getActiveContent(deckId);
      if (activeContent?.contentId && activeContent.contentType === 'scene') {
        await engine.setSceneMute(activeContent.contentId, true);
        result.mutedScene = activeContent.contentId;
      }
    }

    return result;
  }

  describe('when stopping loop-a with active scene', () => {
    const sceneId = 'scene-123';

    beforeEach(() => {
      mockRuleEngine.getActiveContent.mockReturnValue({
        contentId: sceneId,
        contentType: 'scene',
      });
    });

    it('should mute the active scene when stopping loop-a', async () => {
      const result = await simulateDeckStopMuting('loop-a', mockEngine, mockRuleEngine);

      expect(result.mutedScene).toBe(sceneId);
      expect(mockEngine.deckStop).toHaveBeenCalledWith('loop-a');
      expect(mockEngine.setSceneMute).toHaveBeenCalledWith(sceneId, true);
    });

    it('should call deckStop BEFORE setSceneMute', async () => {
      const callOrder: string[] = [];
      mockEngine.deckStop.mockImplementation(async () => {
        callOrder.push('deckStop');
        return { ok: true };
      });
      mockEngine.setSceneMute.mockImplementation(async () => {
        callOrder.push('setSceneMute');
        return { ok: true };
      });

      await simulateDeckStopMuting('loop-a', mockEngine, mockRuleEngine);

      expect(callOrder).toEqual(['deckStop', 'setSceneMute']);
    });
  });

  describe('when stopping loop-b with active scene', () => {
    const sceneId = 'scene-456';

    beforeEach(() => {
      mockRuleEngine.getActiveContent.mockReturnValue({
        contentId: sceneId,
        contentType: 'scene',
      });
    });

    it('should mute the active scene when stopping loop-b', async () => {
      const result = await simulateDeckStopMuting('loop-b', mockEngine, mockRuleEngine);

      expect(result.mutedScene).toBe(sceneId);
      expect(mockEngine.deckStop).toHaveBeenCalledWith('loop-b');
      expect(mockEngine.setSceneMute).toHaveBeenCalledWith(sceneId, true);
    });
  });

  describe('when stopping deck with no active content', () => {
    beforeEach(() => {
      mockRuleEngine.getActiveContent.mockReturnValue(null);
    });

    it('should NOT call setSceneMute when no active content', async () => {
      const result = await simulateDeckStopMuting('loop-a', mockEngine, mockRuleEngine);

      expect(result.mutedScene).toBeNull();
      expect(mockEngine.deckStop).toHaveBeenCalledWith('loop-a');
      expect(mockEngine.setSceneMute).not.toHaveBeenCalled();
    });
  });

  describe('when stopping deck with active transition (not scene)', () => {
    beforeEach(() => {
      mockRuleEngine.getActiveContent.mockReturnValue({
        contentId: 'transition-123',
        contentType: 'transition',  // Not 'scene'
      });
    });

    it('should NOT mute when content is a transition', async () => {
      const result = await simulateDeckStopMuting('loop-a', mockEngine, mockRuleEngine);

      expect(result.mutedScene).toBeNull();
      expect(mockEngine.deckStop).toHaveBeenCalledWith('loop-a');
      expect(mockEngine.setSceneMute).not.toHaveBeenCalled();
    });
  });

});

/**
 * Tests for cue deck (loop-a) clone muting behavior
 *
 * Core Rule: When playing the original scene on loop-a (cue deck),
 * we must MUTE any clone of that scene on loop-b (performance deck).
 * This prevents audio bleed when the user wants to preview the original.
 */
describe('Cue Deck (loop-a) Clone Muting Behavior', () => {
  let mockEngine: MockEngine;
  let mockProjectBindingService: MockProjectBindingService;
  let mockDeckAssignmentService: MockDeckAssignmentService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockEngine = createMockEngine();
    mockProjectBindingService = createMockProjectBindingService();
    mockDeckAssignmentService = createMockDeckAssignmentService();

    // Default mock responses
    mockEngine.setSceneMute.mockResolvedValue({ ok: true });
  });

  /**
   * Simulate the cue deck clone muting logic from deck:play handler in ipc.ts
   * When playing on loop-a, mute any clone on loop-b that's the same scene
   */
  async function simulateCueDeckCloneMuting(
    deckId: string,
    contentId: string,
    engine: MockEngine,
    projectBindingService: MockProjectBindingService,
    deckAssignmentService: MockDeckAssignmentService
  ): Promise<{ mutedClone: string | null }> {
    const result = { mutedClone: null as string | null };

    if (deckId !== 'loop-a' || !contentId) {
      return result;
    }

    const project = projectBindingService.getCurrentProject();
    if (!project) {
      return result;
    }

    const loopBAssignment = deckAssignmentService.getActiveAssignment(project.id, 'loop-b');

    // If loop-b has a clone of the scene we're playing on loop-a, mute the clone
    if (loopBAssignment?.sourceSceneId === contentId && loopBAssignment.engineFolderId) {
      await engine.setSceneMute(loopBAssignment.engineFolderId, true);
      result.mutedClone = loopBAssignment.engineFolderId;
    }

    return result;
  }

  describe('when loop-b has a clone of the scene being played on loop-a', () => {
    const sceneId = 'scene-123';
    const cloneId = 'clone-789';
    const projectId = 'project-456';

    beforeEach(() => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: projectId });
      mockDeckAssignmentService.getActiveAssignment.mockReturnValue({
        sourceSceneId: sceneId,
        engineFolderId: cloneId,
      });
    });

    it('should mute the clone when playing original on loop-a', async () => {
      const result = await simulateCueDeckCloneMuting(
        'loop-a',
        sceneId,
        mockEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.mutedClone).toBe(cloneId);
      expect(mockEngine.setSceneMute).toHaveBeenCalledWith(cloneId, true);
    });
  });

  describe('when loop-b has a clone of a DIFFERENT scene', () => {
    const loopASceneId = 'scene-111';
    const loopBSourceSceneId = 'scene-222';
    const cloneId = 'clone-789';
    const projectId = 'project-456';

    beforeEach(() => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: projectId });
      mockDeckAssignmentService.getActiveAssignment.mockReturnValue({
        sourceSceneId: loopBSourceSceneId,  // Different from what we're playing on loop-a
        engineFolderId: cloneId,
      });
    });

    it('should NOT mute the clone when playing a different scene on loop-a', async () => {
      const result = await simulateCueDeckCloneMuting(
        'loop-a',
        loopASceneId,  // Different scene
        mockEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.mutedClone).toBeNull();
      expect(mockEngine.setSceneMute).not.toHaveBeenCalled();
    });
  });

  describe('when playing on loop-b (not loop-a)', () => {
    const sceneId = 'scene-123';
    const projectId = 'project-456';

    beforeEach(() => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: projectId });
    });

    it('should NOT check for clone muting when playing loop-b', async () => {
      const result = await simulateCueDeckCloneMuting(
        'loop-b',  // Not loop-a
        sceneId,
        mockEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.mutedClone).toBeNull();
      expect(mockDeckAssignmentService.getActiveAssignment).not.toHaveBeenCalled();
    });
  });

  describe('when no project is bound', () => {
    const sceneId = 'scene-123';

    beforeEach(() => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    });

    it('should NOT mute when no project', async () => {
      const result = await simulateCueDeckCloneMuting(
        'loop-a',
        sceneId,
        mockEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.mutedClone).toBeNull();
      expect(mockEngine.setSceneMute).not.toHaveBeenCalled();
    });
  });

  describe('when no loop-b assignment exists', () => {
    const sceneId = 'scene-123';
    const projectId = 'project-456';

    beforeEach(() => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({ id: projectId });
      mockDeckAssignmentService.getActiveAssignment.mockReturnValue(null);
    });

    it('should NOT mute when no loop-b assignment', async () => {
      const result = await simulateCueDeckCloneMuting(
        'loop-a',
        sceneId,
        mockEngine,
        mockProjectBindingService,
        mockDeckAssignmentService
      );

      expect(result.mutedClone).toBeNull();
      expect(mockEngine.setSceneMute).not.toHaveBeenCalled();
    });
  });
});
