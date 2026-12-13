/**
 * S-468 H4 at the call sites: a METHOD_NOT_FOUND from the engine reaches agents as
 * `engine_feature_unavailable, retryable:false` (it used to say
 * `engine_unreachable, retryable:true`, so agents retried a call that can never work).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type R = { ok: boolean; data?: unknown; error?: string; errorCode?: string };
const mockStopInputMonitoring = jest.fn<() => Promise<R>>();
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({ stopInputMonitoring: () => mockStopInputMonitoring() }),
}));
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: jest.fn(async () => ({ ok: true, project: { id: 'p1', name: 'P' } })),
  requireTransitionNotRendering: jest.fn(async () => ({ ok: true })),
}));

jest.mock('../../services/core-project-state', () => ({
  getCurrentCoreProject: () => ({ id: 'core:test', openedAt: 1, openEpoch: 1 }),
  isCoreProjectClosing: () => false,
  isCoreProjectOpening: () => false,
}));

import { input_monitoring_stop } from '../recording-tools';
import { chainUnreadableRemediation } from '../../services/instrument-slot-read';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('engine_feature_unavailable at the sites (S-468 H4)', () => {
  it('a recording tool reports METHOD_NOT_FOUND as permanent', async () => {
    mockStopInputMonitoring.mockResolvedValue({ ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' });
    const res = await input_monitoring_stop.handler({});
    expect(res.success).toBe(false);
    expect(res.remediation?.category).toBe('engine_feature_unavailable');
    expect(res.remediation?.retryable).toBe(false);
  });

  it('a monitoring transport fault does not recommend replaying a possibly applied mutation', async () => {
    mockStopInputMonitoring.mockResolvedValue({ ok: false, error: 'Not connected' });
    const res = await input_monitoring_stop.handler({});
    expect(res.remediation?.category).toBe('engine_unreachable');
    expect(res.remediation?.retryable).toBe(false);
    expect(mockStopInputMonitoring).toHaveBeenCalledTimes(1);
  });

  it('chain_unreadable: METHOD_NOT_FOUND is permanent; a timeout or an uncoded failure stays retryable', () => {
    expect(chainUnreadableRemediation('m', 'METHOD_NOT_FOUND')).toMatchObject({ category: 'engine_feature_unavailable', retryable: false });
    expect(chainUnreadableRemediation('m', 'RPC_TIMEOUT')).toMatchObject({ category: 'engine_unreachable', retryable: true });
    expect(chainUnreadableRemediation('m')).toMatchObject({ category: 'engine_unreachable', retryable: true });
  });
});
