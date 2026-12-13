/**
 * @jest-environment node
 *
 * Tier-B 4 — the undo bridge: user_undo / user_redo drive the USER'S Cmd-Z
 * stack (undo-service), closing the "undo that" gap when "that" was a
 * hand-made UI edit. Distinct from sas_history_* (agent checkpoints).
 */

const mockUndo = jest.fn();
const mockRedo = jest.fn();
jest.mock('../../services/undo-service', () => ({
  undo: (...a: unknown[]) => mockUndo(...a),
  redo: (...a: unknown[]) => mockRedo(...a),
}));

const mockProjectBindingService = { getCurrentProject: jest.fn() };
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

import { user_undo, user_redo } from '../history-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockProjectBindingService.getCurrentProject.mockReturnValue({ id: 'p1', name: 'P' });
});

describe('user_undo', () => {
  it('undoes the top user edit and emits undo:applied', async () => {
    mockUndo.mockResolvedValue({
      ok: true,
      label: 'Delete track "Bass"',
      op: 'track.remove',
      canUndo: true,
      canRedo: true,
    });
    const result = await user_undo.handler({});
    expect(result.success).toBe(true);
    expect(result.message).toContain('Delete track "Bass"');
    expect(result.changes).toMatchObject({ canUndo: true, canRedo: true, op: 'track.remove' });
    expect(result.events?.[0]).toMatchObject({
      type: 'undo:applied',
      payload: { direction: 'undo', label: 'Delete track "Bass"' },
    });
    // Redo affordance surfaces as a next step.
    expect(result.nextSteps?.[0].mcp?.tool).toBe('user_redo');
  });

  it('empty stack → structured failure that never points at sas_history_undo (refused on core projects, D-679)', async () => {
    mockUndo.mockResolvedValue({ ok: false, canUndo: false, canRedo: false, error: 'nothing_to_undo' });
    const result = await user_undo.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('nothing_to_undo');
    expect(result.suggestion).toMatch(/sas_history_list/);
    expect(result.suggestion).not.toMatch(/sas_history_undo/);
  });

  it('its description never sends the agent to sas_history_undo', () => {
    expect(user_undo.description).not.toMatch(/sas_history_undo/);
    expect(user_undo.description).toMatch(/one undo history/);
  });

  it('gates on a bound project', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    const result = await user_undo.handler({});
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
    expect(mockUndo).not.toHaveBeenCalled();
  });
});

describe('user_redo', () => {
  it('re-applies and emits undo:applied with direction redo', async () => {
    mockRedo.mockResolvedValue({
      ok: true,
      label: 'Delete track "Bass"',
      op: 'track.remove',
      canUndo: true,
      canRedo: false,
    });
    const result = await user_redo.handler({});
    expect(result.success).toBe(true);
    expect(result.events?.[0]).toMatchObject({
      type: 'undo:applied',
      payload: { direction: 'redo' },
    });
  });

  it('nothing to redo → structured failure', async () => {
    mockRedo.mockResolvedValue({ ok: false, canUndo: true, canRedo: false, error: 'nothing_to_redo' });
    const result = await user_redo.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('nothing_to_redo');
  });
});
