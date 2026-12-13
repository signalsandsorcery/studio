/**
 * S-133 — the irreversible-operation approval gate:
 * - `irreversibleWhen(params)`: a tool mixing a read with irreversible
 *   actions (a `get` vs create / rotate / revoke) gates only
 *   the irreversible calls;
 * - the arrangement export (files on disk) is gated for agents, like export_audio
 *   (S-591C: the share link tool went with the legacy cloud sync);
 * - the Export dialog does NOT ask twice: it has its own narrow IPC
 *   (arrangement:export → the same handler, no gate). tools:execute itself
 *   has NO way to skip the gate — a panel in the renderer can reach
 *   window.electronAPI, so a generic skip would bypass every irreversible tool.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { ToolRegistry } from '../tool-registry';
import type { ToolDefinition, OperationResult } from '../../../shared/types/tool-registry.types';
import { arrangement_export } from '../../tools/arrangement-export-tools';

jest.mock('../approval-gate', () => ({
  requireToolApproval: jest.fn(async () => ({ approved: false, reason: 'User declined approval' })),
}));
const { requireToolApproval } = require('../approval-gate') as { requireToolApproval: jest.Mock };

const ran: string[] = [];
function tool(name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object' as const, properties: {}, required: [] },
    handler: async (): Promise<OperationResult> => {
      ran.push(name);
      return { success: true, action: name, message: 'ok' };
    },
    ...extra,
  };
}

describe('the approval gate (S-133)', () => {
  let registry: ToolRegistry;
  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();
    ran.length = 0;
    requireToolApproval.mockClear();
  });

  it('an irreversible tool asks first (declined → never runs)', async () => {
    registry.register(tool('write_files', { irreversible: true }));
    const r = await registry.execute('write_files', {}, { provenance: 'agent' });
    expect(r).toMatchObject({ success: false, error: 'User declined approval' });
    expect(requireToolApproval).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([]);
  });

  it('an unknown execute option cannot skip the gate (there is no such switch)', async () => {
    registry.register(tool('write_files', { irreversible: true }));
    const r = await registry.execute('write_files', {}, { provenance: 'user', userConfirmed: true } as never);
    expect(r.success).toBe(false);
    expect(requireToolApproval).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([]);
  });

  it('irreversibleWhen: only the irreversible calls are asked — a read runs free', async () => {
    registry.register(tool('share', { irreversible: true, irreversibleWhen: (p) => p.action !== 'get' }));
    expect((await registry.execute('share', { action: 'get' }, { provenance: 'agent' })).success).toBe(true);
    expect(requireToolApproval).not.toHaveBeenCalled();
    expect((await registry.execute('share', { action: 'create' }, { provenance: 'agent' })).success).toBe(false);
    expect(requireToolApproval).toHaveBeenCalledTimes(1);
    expect(ran).toEqual(['share']);
  });

  it('irreversibleWhen without irreversible gates nothing (irreversible stays the switch)', async () => {
    registry.register(tool('plain', { irreversibleWhen: () => true }));
    expect((await registry.execute('plain', {}, { provenance: 'agent' })).success).toBe(true);
    expect(requireToolApproval).not.toHaveBeenCalled();
  });
});

describe('the arrangement tools that leave the app are gated (S-133)', () => {
  it('arrangement_export writes files outside the app: irreversible, every call', () => {
    expect(arrangement_export.irreversible).toBe(true);
    expect(arrangement_export.irreversibleWhen).toBeUndefined();
  });
});
