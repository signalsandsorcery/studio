/**
 * Tests for the generic workflow-progress bus.
 *
 * The bus is a singleton EventEmitter consumed by `ipc-chat-plugin.ts` to
 * translate sub-task progress from long-running workflows into
 * `workflow_progress` AgentLoopEvents in the chat panel. These tests cover
 * subscribe/emit/unsubscribe + the listener-isolation guarantee.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  emitWorkflowProgress,
  onWorkflowProgress,
  _resetWorkflowProgressListenersForTests,
  type WorkflowProgressEvent,
} from '../workflow-progress-bus';

beforeEach(() => {
  _resetWorkflowProgressListenersForTests();
});

describe('workflow-progress-bus', () => {
  it('delivers events to every subscribed listener', () => {
    const a = jest.fn();
    const b = jest.fn();
    onWorkflowProgress(a);
    onWorkflowProgress(b);

    const event: WorkflowProgressEvent = {
      workflowId: 'scan_audio_directory:abc',
      label: 'Scanning 3 files',
      items: [
        { name: 'a.wav', status: 'running' },
        { name: 'b.wav', status: 'planned' },
      ],
    };
    emitWorkflowProgress(event);

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenCalledWith(event);
    expect(b).toHaveBeenCalledWith(event);
  });

  it('stops delivering to a listener after its unsubscribe runs', () => {
    const listener = jest.fn();
    const unsub = onWorkflowProgress(listener);
    emitWorkflowProgress({ workflowId: 'w:1', items: [] });
    expect(listener).toHaveBeenCalledTimes(1);

    unsub();
    emitWorkflowProgress({ workflowId: 'w:2', items: [] });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('isolates a misbehaving listener — other listeners still receive the event', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = jest.fn(() => {
      throw new Error('oops');
    });
    const good = jest.fn();
    onWorkflowProgress(bad);
    onWorkflowProgress(good);

    emitWorkflowProgress({ workflowId: 'w:3', items: [] });

    expect(bad).toHaveBeenCalledTimes(1);
    expect(good).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('no-ops when there are no subscribers', () => {
    expect(() =>
      emitWorkflowProgress({ workflowId: 'lonely', items: [] }),
    ).not.toThrow();
  });
});
