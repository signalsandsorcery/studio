/**
 * S-133 — the Export dialog exports without a second approval, and nothing
 * else gets that. arrangement_export is irreversible (it writes files outside
 * the app): over tools:execute it asks the user. The dialog's own
 * arrangement:export IPC runs the SAME tool handler without the gate (the
 * user just clicked Export in our dialog). tools:execute ignores any extra
 * argument — a renderer panel can reach window.electronAPI, so no caller can
 * skip the gate for any irreversible tool there.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type Handler = (...args: unknown[]) => Promise<unknown>;
const mockHandlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler): void => void mockHandlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: (): unknown[] => [], getFocusedWindow: (): null => null },
}));
jest.mock('../../services/approval-gate', () => ({
  requireToolApproval: jest.fn(async () => ({ approved: false, reason: 'User declined approval' })),
}));
const mockExport = jest.fn(async (params: Record<string, unknown>) => ({ success: true, action: 'arrangement_export', message: 'started', changes: { jobId: 'job-1', params } }));
const mockCancel = jest.fn(async (params: Record<string, unknown>) => ({ success: true, action: 'arrangement_export_cancel', message: 'cancelling', changes: params }));
jest.mock('../../tools/arrangement-export-tools', () => ({
  arrangement_export: {
    name: 'arrangement_export',
    description: 'export',
    irreversible: true,
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: (p: Record<string, unknown>) => mockExport(p),
  },
  arrangement_export_cancel: {
    name: 'arrangement_export_cancel',
    description: 'cancel',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: (p: Record<string, unknown>) => mockCancel(p),
  },
}));

import { registerArrangementHandlers } from '../arrangement';
import { registerToolsMcpHandlers } from '../tools-mcp';
import { ToolRegistry } from '../../services/tool-registry';
import { arrangement_export } from '../../tools/arrangement-export-tools';
import type { ToolDefinition } from '../../../shared/types/tool-registry.types';

const { requireToolApproval } = require('../../services/approval-gate') as { requireToolApproval: jest.Mock };
const call = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = mockHandlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn({}, ...args);
};

beforeEach(() => {
  mockHandlers.clear();
  registerArrangementHandlers();
  registerToolsMcpHandlers();
  ToolRegistry.getInstance().clear();
  ToolRegistry.getInstance().register(arrangement_export as unknown as ToolDefinition);
  requireToolApproval.mockClear();
  mockExport.mockClear();
  mockCancel.mockClear();
});

describe('arrangement:export (S-133)', () => {
  it('the dialog\'s Export runs the export handler with no approval prompt', async () => {
    const reply = await call('arrangement:export', { outputs: ['mix'] });
    expect(reply).toMatchObject({ success: true, changes: { jobId: 'job-1' } });
    expect(mockExport).toHaveBeenCalledWith({ outputs: ['mix'] });
    expect(requireToolApproval).not.toHaveBeenCalled();
  });

  it('the dialog\'s Cancel runs the cancel handler', async () => {
    await call('arrangement:exportCancel', 'job-1');
    expect(mockCancel).toHaveBeenCalledWith({ jobId: 'job-1' });
  });

  it('tools:execute(\'arrangement_export\') still asks — declined, nothing runs', async () => {
    const reply = (await call('tools:execute', 'arrangement_export', { outputs: ['mix'] })) as { success: boolean; result?: { success: boolean } };
    expect(requireToolApproval).toHaveBeenCalledTimes(1);
    expect(reply.result?.success).toBe(false);
    expect(mockExport).not.toHaveBeenCalled();
  });

  it('a 4th argument to tools:execute changes NOTHING (regression guard: no gate bypass for panels)', async () => {
    // Distinct params: tools:execute's duplicate prevention would otherwise hand back the previous call's promise.
    await call('tools:execute', 'arrangement_export', { outputs: ['stems'] }, 'req-1', { userConfirmed: true });
    expect(requireToolApproval).toHaveBeenCalledTimes(1);
    expect(mockExport).not.toHaveBeenCalled();
  });
});
