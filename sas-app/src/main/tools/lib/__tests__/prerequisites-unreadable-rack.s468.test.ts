/**
 * S-468 R9 (L5 audit §2 row 23): requireTrackHasPlugin read a FAILED plugin.list as an
 * empty rack and told the agent to "Load a plugin into the rack first" (dsl_load_fx_chain),
 * which stacked a second chain on the one already there. An unread rack is now an engine
 * failure, with nothing to load.
 */
import { describe, it, expect, jest } from '@jest/globals';

const mockGetPluginList = jest.fn<(id: string) => Promise<{ ok: boolean; data?: unknown[]; error?: string; errorCode?: string }>>();
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({ getPluginList: (id: string) => mockGetPluginList(id) }),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn() },
}));

import { requireTrackHasPlugin } from '../prerequisites';

describe('requireTrackHasPlugin: unreadable is not empty (S-468 R9)', () => {
  it('a failed read is an engine failure that never points at dsl_load_fx_chain', async () => {
    mockGetPluginList.mockResolvedValue({ ok: false, error: 'timed out', errorCode: 'RPC_TIMEOUT' });
    const res = await requireTrackHasPlugin('3006', 'fx_remove_plugin');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errorResult.remediation?.category).toBe('engine_unreachable');
    expect(res.errorResult.remediation?.mcp?.tool).not.toBe('dsl_load_fx_chain');
    expect(res.errorResult.message).toMatch(/could not read/i);
  });

  it('METHOD_NOT_FOUND is permanent', async () => {
    mockGetPluginList.mockResolvedValue({ ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' });
    const res = await requireTrackHasPlugin('3006', 'fx_remove_plugin');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errorResult.remediation).toMatchObject({ category: 'engine_feature_unavailable', retryable: false });
  });

  it('an empty rack that was READ still says load a plugin first', async () => {
    mockGetPluginList.mockResolvedValue({ ok: true, data: [] });
    const res = await requireTrackHasPlugin('3006', 'fx_remove_plugin');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errorResult.remediation?.category).toBe('validation_failed');
  });
});
