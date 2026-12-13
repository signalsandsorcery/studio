/**
 * Tests for the workflow:completed handler — verifies the summary toast
 * fires once per workflow with the correct success / failure styling.
 */

import { handleWorkflowCompleted } from '../../handlers/workflow-handlers';
import type { OrchestratorHandlerContext } from '../../types';

function makeMockCtx(): jest.Mocked<OrchestratorHandlerContext> {
  return {
    selectSceneOnLeftDeck: jest.fn(),
    getLeftDeckSceneId: jest.fn().mockReturnValue(null),
    expandSection: jest.fn(),
    focusTrack: jest.fn(),
    focusScene: jest.fn(),
    pulseFx: jest.fn(),
    toast: jest.fn(),
  };
}

describe('handleWorkflowCompleted', () => {
  it('shows a success toast with the workflow name and summary when success=true', () => {
    const ctx = makeMockCtx();
    handleWorkflowCompleted(
      {
        type: 'workflow:completed',
        timestamp: 0,
        provenance: 'agent',
        payload: {
          workflow: 'compose_scene',
          success: true,
          childEventCount: 5,
          summary: "Composed 'Drop' with 4 tracks",
        },
      },
      ctx
    );
    expect(ctx.toast).toHaveBeenCalledWith({
      type: 'success',
      title: 'compose_scene',
      message: "Composed 'Drop' with 4 tracks",
    });
  });

  it('shows an error toast when success=false', () => {
    const ctx = makeMockCtx();
    handleWorkflowCompleted(
      {
        type: 'workflow:completed',
        timestamp: 0,
        provenance: 'agent',
        payload: {
          workflow: 'create_transition',
          success: false,
          childEventCount: 0,
          summary: "Failed at step 'create_transition'",
        },
      },
      ctx
    );
    expect(ctx.toast).toHaveBeenCalledWith({
      type: 'error',
      title: 'create_transition failed',
      message: "Failed at step 'create_transition'",
    });
  });

  it('skips on user provenance (the user already saw the workflow)', () => {
    const ctx = makeMockCtx();
    handleWorkflowCompleted(
      {
        type: 'workflow:completed',
        timestamp: 0,
        provenance: 'user',
        payload: {
          workflow: 'compose_scene',
          success: true,
          childEventCount: 5,
        },
      },
      ctx
    );
    expect(ctx.toast).not.toHaveBeenCalled();
  });
});
