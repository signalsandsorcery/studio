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

import { setCurrentCoreProject, type CoreProjectState } from '../../services/core-project-state';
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
    setCurrentCoreProject(null);
    _resetMutationBroadcasterForTests();
  });

  async function invoke(method: string): Promise<unknown> {
    const handler = handlers.get('tools:execute');
    expect(handler).toBeDefined();
    return (handler as (...args: unknown[]) => Promise<unknown>)(null, method, {});
  }

  const enter = (id = 'A'): void => setCurrentCoreProject({ id, openedAt: 1 } as CoreProjectState);
  const remove = (alias: string, sender = 1) => handlers.get(alias)!(
    { sender: { id: sender }, processId: 10, frameId: 2 }, 'recording_audio_delete', { sessionId: 'a'.repeat(32) },
  ) as Promise<{ result: { success: boolean; error?: string } }>;

  it.each(['tools:execute', 'mcp:execute'])('keeps %s results inside the original opening', async first => {
    enter();
    const second = first === 'tools:execute' ? 'mcp:execute' : 'tools:execute';
    executeMock.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error: 'refused' });
    expect((await remove(first)).result.success).toBe(true);
    enter('B');
    enter();
    expect((await remove(second)).result.error).toBe('refused');
    expect(executeMock).toHaveBeenCalledTimes(2);
  });

  it('does not replay a settled approval refusal on a fresh attempt', async () => {
    enter();
    executeMock.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true });
    expect((await remove('tools:execute')).result.success).toBe(false);
    expect((await remove('tools:execute')).result.success).toBe(true);
    expect(executeMock).toHaveBeenCalledTimes(2);
  });

  it.each(['tools:execute', 'mcp:execute'])('refuses %s before registry dispatch if reopened during import', async alias => {
    enter();
    const pending = remove(alias);
    enter();
    expect((await pending).result.error).toBe('RECORDING_PROJECT_CHANGED');
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('joins pending calls across aliases only within one sender and opening', async () => {
    enter();
    let release!: () => void;
    const wait = new Promise<void>(r => { release = r; });
    let signal!: () => void;
    const started = new Promise<void>(r => { signal = r; });
    executeMock.mockImplementationOnce(async () => { signal(); await wait; return { success: true }; })
      .mockResolvedValue({ success: false, error: 'other' });
    const a = remove('tools:execute');
    await started;
    const joined = remove('mcp:execute');
    const other = remove('tools:execute', 2);
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    expect((await a).result.success).toBe(true);
    expect((await joined).result.success).toBe(true);
    expect((await other).result.error).toBe('other');
    expect(executeMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a delayed acknowledgement in its own invocation without refreshing a reopened project', async () => {
    enter();
    executeMock.mockImplementationOnce(async () => { enter(); return { success: true }; });
    expect((await remove('tools:execute')).result.success).toBe(true);
    expect(broadcasts).toHaveLength(0);
    executeMock.mockResolvedValueOnce({ success: false, error: 'new refusal' });
    expect((await remove('tools:execute')).result.error).toBe('new refusal');
    expect(executeMock).toHaveBeenCalledTimes(2);
  });

  it.each(['sas_history_list', 'sas_inspect_history', 'midi_read_notes'])(
    'reads fresh %s after an edit and a project switch across both IPC aliases',
    async method => {
      const params = method === 'midi_read_notes' ? { trackId: 't1' } : {};
      const read = (channel: string, id: string) => handlers.get(channel)!(null, method, params, id);
      enter('A');
      executeMock.mockResolvedValueOnce({ success: true, seq: 1, project: 'A' })
        .mockResolvedValueOnce({ success: true, seq: 2, project: 'A' })
        .mockResolvedValueOnce({ success: true, seq: 1, project: 'B' });
      expect(await read('tools:execute', 'first')).toMatchObject({ result: { project: 'A', seq: 1 } });
      expect(await read('mcp:execute', 'edited')).toMatchObject({ result: { project: 'A', seq: 2 } });
      enter('B');
      expect(await read('tools:execute', 'switched')).toMatchObject({ result: { project: 'B', seq: 1 } });
      expect(executeMock).toHaveBeenCalledTimes(3);
    }
  );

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
