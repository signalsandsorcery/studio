/**
 * compose_contract / compose_scene — optional timeSignature param
 * (Migration 078): unsupported values return the mkRemediation
 * 'unsupported_value' envelope (clone of the barLength block); valid values
 * thread into scene creation via createSceneWithEngine's apply-after-create.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// ── compose_contract mocks (mirrors compose-contract-tool.test.ts) ─────────

const mockCreateScene = jest.fn<any>();
const mockSetSceneBars = jest.fn<any>();
const mockGenerateContractFromPrompt = jest.fn<any>();
const mockGetCurrentProject = jest.fn<any>();
const mockRequireProjectAsync = jest.fn<any>();

jest.mock('../../services/scene-service', () => ({
  createSceneWithEngine: (...args: unknown[]) => mockCreateScene(...args),
  setSceneBars: (...args: unknown[]) => mockSetSceneBars(...args),
  ALLOWED_SCENE_BARS: [2, 4, 8, 16] as const,
}));
jest.mock('../../../music-engine/services/contract-prompt-service', () => ({
  generateContractFromPrompt: (...args: unknown[]) => mockGenerateContractFromPrompt(...args),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));
jest.mock('../../tools/lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => mockRequireProjectAsync(...args),
}));
jest.mock('../../services/sibling-scene-context', () => ({
  gatherSiblingScenes: jest.fn<any>(async () => []),
}));

// compose_scene's workflow module is heavy (plugin host chain) — the wrapper
// validation under test never reaches it for invalid input.
const mockRunComposeScene = jest.fn<any>();
jest.mock('../compose-scene', () => ({
  ALLOWED_SCENE_BARS: [2, 4, 8, 16] as const,
  runComposeScene: (...args: unknown[]) => mockRunComposeScene(...args),
}));

import { composeContractTool } from '../compose-contract-tool';
import { composeSceneTool } from '../compose-scene-tool';
import { JobManager } from '../../services/job-manager';

const SUCCESS_GATE = { ok: true, project: { id: 'p1', name: 'Test', activeSceneId: null } };

function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

beforeEach(() => {
  jest.clearAllMocks();
  resetJobMgr();
  mockRequireProjectAsync.mockResolvedValue(SUCCESS_GATE);
  mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'Test', activeSceneId: null });
});

describe('compose_contract — timeSignature validation', () => {
  it("returns the 'unsupported_value' remediation for a meter outside the curated list", async () => {
    const result = await composeContractTool.handler({
      name: 'Waltz',
      description: 'a waltz',
      timeSignature: '13/16',
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe('Invalid timeSignature');
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(result.error).toContain('timeSignature must be one of');
    expect(mockCreateScene).not.toHaveBeenCalled();
  });

  it('threads a valid meter into createSceneWithEngine (apply-after-create)', async () => {
    mockCreateScene.mockResolvedValue({
      dbScene: { id: 'db-1', timeSignature: '3/4' },
      engineSceneId: 'eng-1',
    });
    mockGenerateContractFromPrompt.mockResolvedValue({ success: false });

    await composeContractTool.handler({
      name: 'Waltz',
      description: 'a waltz',
      timeSignature: '3/4',
    });
    // Drain the async job (contract path is exercised elsewhere; we only pin
    // the creation call shape here).
    await new Promise((r) => setTimeout(r, 50));

    expect(mockCreateScene).toHaveBeenCalledWith('Waltz', undefined, { timeSignature: '3/4' });
  });

  it('keeps the legacy single-arg call shape when timeSignature is omitted', async () => {
    mockCreateScene.mockResolvedValue({
      dbScene: { id: 'db-1' },
      engineSceneId: 'eng-1',
    });
    mockGenerateContractFromPrompt.mockResolvedValue({ success: false });

    await composeContractTool.handler({ name: 'Plain', description: 'plain' });
    await new Promise((r) => setTimeout(r, 50));

    expect(mockCreateScene).toHaveBeenCalledWith('Plain');
  });
});

describe('compose_scene — timeSignature validation', () => {
  const tracks = [{ name: 'Bass', role: 'bass', prompt: 'deep' }];

  it("returns the 'unsupported_value' remediation for a meter outside the curated list", async () => {
    const result = await composeSceneTool.handler({
      description: 'lo-fi',
      sceneName: 'Verse',
      tracks,
      timeSignature: '3/8',
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe('Invalid timeSignature');
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(mockRunComposeScene).not.toHaveBeenCalled();
  });

  it('forwards a valid meter to runComposeScene', async () => {
    mockRunComposeScene.mockResolvedValue({ success: true, changes: {} });

    await composeSceneTool.handler({
      description: 'lo-fi',
      sceneName: 'Verse',
      tracks,
      timeSignature: '6/8',
    });
    await new Promise((r) => setTimeout(r, 50));

    expect(mockRunComposeScene).toHaveBeenCalledWith(
      expect.objectContaining({ timeSignature: '6/8' }),
    );
  });

  it('forwards undefined when omitted (inheritance happens at creation)', async () => {
    mockRunComposeScene.mockResolvedValue({ success: true, changes: {} });

    await composeSceneTool.handler({ description: 'lo-fi', sceneName: 'Verse', tracks });
    await new Promise((r) => setTimeout(r, 50));

    expect(mockRunComposeScene).toHaveBeenCalledWith(
      expect.objectContaining({ timeSignature: undefined }),
    );
  });
});
