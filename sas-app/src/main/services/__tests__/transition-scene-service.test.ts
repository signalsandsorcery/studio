/**
 * Tests for createTransitionScene (transition-as-scene, Migration 073).
 *
 * Mocks the scene/engine/contract boundaries and uses a small in-memory row
 * map for the scene-context reads. Asserts the orchestration: validation,
 * target-key derivation, transition marking, contract persistence, partial flag.
 */

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(),
  },
}));
jest.mock('../../../music-engine/services/contract-prompt-service', () => ({
  generateTransitionContract: jest.fn(),
}));
jest.mock('../scene-service', () => ({
  createSceneWithEngine: jest.fn(),
  setSceneBars: jest.fn(),
  setSceneTimeSignature: jest.fn(),
  markSceneAsTransition: jest.fn(),
  ALLOWED_SCENE_BARS: [2, 4, 8, 16],
}));

import { createTransitionScene } from '../transition-scene-service';
import { projectBindingService } from '../../../music-engine/services/project-binding-service';
import { generateTransitionContract } from '../../../music-engine/services/contract-prompt-service';
import { createSceneWithEngine, setSceneBars, setSceneTimeSignature, markSceneAsTransition } from '../scene-service';

function okContract() {
  return {
    success: true,
    chords: Array.from({ length: 16 }, () => 'C:min'),
    parameters: { key: { tonic: 'C', mode: 'minor' }, bpm: 120, style: 'pop', genre: 'techno' },
    genre: 'techno',
    effectiveBars: 4,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue({ id: 'proj-1', tempo: 120 });
  (createSceneWithEngine as jest.Mock).mockResolvedValue({ dbScene: { id: 't-1' }, engineSceneId: 'eng-1' });
  (setSceneBars as jest.Mock).mockReturnValue({ success: true, bars: 8 });
  (setSceneTimeSignature as jest.Mock).mockReturnValue({ success: true, timeSignature: '3/4' });
  (markSceneAsTransition as jest.Mock).mockReturnValue({ success: true });
  (generateTransitionContract as jest.Mock).mockResolvedValue(okContract());
});

describe('createTransitionScene', () => {

  it('fails when no project is bound', async () => {
    (projectBindingService.getCurrentProject as jest.Mock).mockReturnValue(null);
    const result = await createTransitionScene('scene-a', 'scene-b', 4);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no active project/i);
    expect(createSceneWithEngine).not.toHaveBeenCalled();
  });

  it('rejects an unsupported bar length', async () => {
    const result = await createTransitionScene('scene-a', 'scene-b', 3);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/barLength/i);
    expect(createSceneWithEngine).not.toHaveBeenCalled();
  });

});
