/**
 * Regression: the tools:execute IPC path must broadcast
 * `mutations:tool-executed` after a SUCCESSFUL execute, exactly like
 * /api/v1/execute does.
 *
 * Pre-fix, renderer-initiated tool calls were a silent third option in the
 * dual-input reactivity rule: the ArrangerPanel (the tools-bridge consumer)
 * could create a transition scene via the seam ✎ handoff and LoopWorkstation
 * — a different component — never heard about it, so the new scene didn't
 * appear until the next periodic project scan.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const handlers = new Map<string, (...args: unknown[]) => unknown>();

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown): void => {
      handlers.set(channel, fn);
    },
  },
}));

const executeMock = jest.fn<() => Promise<Record<string, unknown>>>();
jest.mock('../../services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: (): { execute: typeof executeMock; isReadOnly: (name: string) => boolean; reloadsUi: (name: string) => boolean } => ({
      execute: executeMock,
      isReadOnly: () => false,
      reloadsUi: () => true, // S-389 follow-up: the renderer-reload gate
    }),
  },
}));

jest.mock('../../ipc-duplicate-prevention', () => ({
  ipcDuplicatePrevention: {
    getDuplicatePromise: (): null => null,
    trackRequest: (): void => undefined,
  },
}));

import { registerToolsMcpHandlers } from '../tools-mcp';
import {
  setMutationBroadcaster,
  _resetMutationBroadcasterForTests,
} from '../../services/mutation-broadcaster';

describe('tools:execute mutation broadcast', () => {
  const broadcasts: Array<{ event: string; data: unknown }> = [];

  beforeEach(() => {
    handlers.clear();
    broadcasts.length = 0;
    executeMock.mockReset();
    _resetMutationBroadcasterForTests();
    setMutationBroadcaster((event: string, data: unknown) => {
      broadcasts.push({ event, data });
    });
    registerToolsMcpHandlers();
  });

  afterEach(() => {
    _resetMutationBroadcasterForTests();
  });

  async function invoke(method: string): Promise<unknown> {
    const handler = handlers.get('tools:execute');
    expect(handler).toBeDefined();
    return (handler as (...args: unknown[]) => Promise<unknown>)(null, method, {});
  }

  it('broadcasts tool-executed after a successful execute', async () => {
    executeMock.mockResolvedValue({ success: true, action: 'create_transition_scene' });
    const envelope = (await invoke('create_transition_scene')) as { success: boolean };
    expect(envelope.success).toBe(true);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].event).toBe('tool-executed');
    expect((broadcasts[0].data as { action: string }).action).toBe('create_transition_scene');
  });

  it('does NOT broadcast when the tool reports failure', async () => {
    executeMock.mockResolvedValue({ success: false, error: 'nope' });
    await invoke('create_transition_scene');
    expect(broadcasts).toHaveLength(0);
  });
});
