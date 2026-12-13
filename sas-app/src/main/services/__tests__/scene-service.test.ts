import { createSceneWithEngine, deleteSceneWithEngine } from '../scene-service';

// Mock uuid
jest.mock('uuid', () => ({
  v4: jest.fn(),
}));

// Mock dependencies
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
}));

jest.mock('../engine-id-migration-service', () => ({
  updateSceneEngineItemId: jest.fn(),
}));

jest.mock('../playback-rule-engine', () => ({
  getPlaybackRuleEngine: jest.fn(),
}));

import { projectBindingService } from '../../../music-engine/services/project-binding-service';
import { getSharedEngine } from '../../../audio-engine/engine-client';
import { getPlaybackRuleEngine } from '../playback-rule-engine';

const mockEngine = {
  getOrCreateScene: jest.fn(),
  assignSceneToDeck: jest.fn(),
  duplicateScene: jest.fn(),
  getSceneInfo: jest.fn(),
  setTrackAppId: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();
  (getSharedEngine as jest.Mock).mockResolvedValue(mockEngine);
});

describe('createSceneWithEngine', () => {

  it('refuses as production did (no project bound in the binding service), asking neither the binding service nor the engine', async () => {
    // Even a binding service that would answer a scene is not asked: its scene rows were the retired music DB's.

    await expect(createSceneWithEngine('Verse')).rejects.toThrow('Failed to create scene in database (no project bound?)');
    expect(getSharedEngine).not.toHaveBeenCalled();
  });

});

describe('deleteSceneWithEngine', () => {

  it('returns success false when DB delete fails', async () => {
    const mockRuleEngine = {
      getActiveContent: jest.fn().mockReturnValue(null),
      stopDeck: jest.fn(),
      clearActiveContent: jest.fn(),
    };
    (getPlaybackRuleEngine as jest.Mock).mockReturnValue(mockRuleEngine);

    const result = await deleteSceneWithEngine('scene-1');

    expect(result.success).toBe(false);
  });

  it('answers { success: false, newActiveSceneId: null } as production did, never asking the binding service', async () => {
    const mockRuleEngine = {
      getActiveContent: jest.fn().mockReturnValue(null),
      stopDeck: jest.fn(),
      clearActiveContent: jest.fn(),
    };
    (getPlaybackRuleEngine as jest.Mock).mockReturnValue(mockRuleEngine);
    // Even a binding service that would delete is not asked: the scene row was the retired music DB's.

    const result = await deleteSceneWithEngine('scene-1');

    expect(result).toEqual({ success: false, newActiveSceneId: null });
    expect(projectBindingService.getCurrentProject).not.toHaveBeenCalled();
  });
});

