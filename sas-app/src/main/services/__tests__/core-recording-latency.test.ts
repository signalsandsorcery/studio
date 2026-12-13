/** @jest-environment node */
const mockSet = jest.fn();
const mockGet = jest.fn();
const mockAcquire = jest.fn();
const mockPeerCheck = jest.fn();
const mockForbidden = jest.fn(() => { throw new Error('Legacy access forbidden'); });
let mockProject: { id: string; openedAt: number; openEpoch: number } | null;
let mockOpening = false;
let mockClosing = false;
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: () => mockAcquire() }));
jest.mock('../core-project-state', () => ({ getCurrentCoreProject: () => mockProject, isCoreProjectOpening: () => mockOpening, isCoreProjectClosing: () => mockClosing }));
jest.mock('../../index', () => ({ store: { get: mockForbidden, set: mockForbidden } }));
import { currentCoreOperationGuard } from '../core-operation-guard';
import { recordingLatencyResult as run } from '../../tools/core/core-recording-latency-handlers';
beforeEach(() => {
  mockProject = { id: 'core:test', openedAt: 1, openEpoch: 1 }; mockOpening = false; mockClosing = false;
  mockForbidden.mockClear(); mockPeerCheck.mockReset();
  mockSet.mockReset().mockResolvedValue({ ok: true, data: { success: true } });
  mockGet.mockReset().mockResolvedValue({ ok: true, data: { samples: 64 } });
  mockAcquire.mockReset().mockResolvedValue({ captureCoreRecordingLatencyPeer: () => {
    expect(currentCoreOperationGuard()).toEqual(expect.any(Function));
    return { assertCurrent: mockPeerCheck, setOnce: mockSet, getOnce: mockGet };
  } });
});
afterEach(() => { expect(mockForbidden).not.toHaveBeenCalled(); });
it.each(['opening', 'closing', 'none'])('refuses %s before engine acquisition', async state => {
  mockOpening = state === 'opening'; mockClosing = state === 'closing'; if (state === 'none') mockProject = null;
  expect(await run({ samples: 64 })).toMatchObject({ success: false, errorDetails: { applied: false, persisted: false } });
  expect(mockAcquire).not.toHaveBeenCalled();
});
it.each([
  ['SETTINGS_WRITE_FAILED', { applied: false, persisted: false, reason: 'disk', phase: 'Write' }],
  ['SETTINGS_UNAVAILABLE', { applied: false, persisted: false }],
  ['SETTINGS_COMMIT_UNCERTAIN', { applied: false, persisted: 'unknown', reason: 'sync', phase: 'Receipt' }],
])('retains %s evidence', async (code, details) => {
  mockSet.mockResolvedValue({ ok: false, errorCode: code, error: 'original reason', details });
  const result = await run({ samples: 64 });
  expect(result).toMatchObject({ success: false, error: code, message: 'original reason', errorDetails: details, remediation: { retryable: false } });
  expect(result.changes).toBeUndefined(); expect(mockGet).not.toHaveBeenCalled(); expect(mockSet).toHaveBeenCalledTimes(1);
});
it.each([undefined, {}, { applied: true, persisted: false }, { applied: false, persisted: true }])('uncertain malformed details %p stay unknown', async details => {
  mockSet.mockResolvedValue({ ok: false, errorCode: 'SETTINGS_COMMIT_UNCERTAIN', error: 'uncertain', details });
  expect(await run({ samples: 64 })).toMatchObject({ success: false, errorDetails: { applied: 'unknown', persisted: 'unknown' } });
});
it('timeout is conservative with no replay', async () => {
  mockSet.mockResolvedValue({ ok: false, errorCode: 'RPC_TIMEOUT', error: 'timeout' });
  expect(await run({ samples: 64 })).toMatchObject({ success: false, error: 'RPC_TIMEOUT', errorDetails: { applied: 'unknown', persisted: 'unknown' }, remediation: { retryable: false } });
  expect(mockSet).toHaveBeenCalledTimes(1);
});
it('thrown transport preserves uncertainty without replay', async () => {
  mockSet.mockRejectedValue(new Error('socket gone'));
  expect(await run({ samples: 64 })).toMatchObject({ success: false, errorDetails: { applied: 'unknown', persisted: 'unknown' } });
  expect(mockSet).toHaveBeenCalledTimes(1);
});
it.each([undefined, null, {}, { success: false }, { success: 1 }, { success: true, refused: 'no' }])('rejects invalid ACK %p without invented durability', async data => {
  mockSet.mockResolvedValue({ ok: true, data });
  expect(await run({ samples: 64 })).toMatchObject({ success: false, error: 'INVALID_ENGINE_RESPONSE', errorDetails: { applied: 'unknown', persisted: 'unknown' } });
  expect(mockGet).not.toHaveBeenCalled();
});
it.each([{ ok: false, error: 'read failed' }, { ok: true, data: { samples: 65 } }, { ok: true, data: {} }])('readback %p never erases acknowledged durable write', async reply => {
  mockGet.mockResolvedValue(reply);
  expect(await run({ samples: 64 })).toMatchObject({ success: false, error: 'LATENCY_READBACK_UNCONFIRMED', errorDetails: { applied: true, persisted: true } });
  expect(mockSet).toHaveBeenCalledTimes(1);
});
it('peer replacement after acknowledgment preserves evidence and prevents readback', async () => {
  mockSet.mockImplementationOnce(async () => { mockPeerCheck.mockImplementation(() => { throw new Error('peer replaced'); }); return { ok: true, data: { success: true } }; });
  expect(await run({ samples: 64 })).toMatchObject({ success: false, errorDetails: { applied: true, persisted: true } });
  expect(mockGet).not.toHaveBeenCalled();
});
it('project reopen during readback fails without erasing commit or replay', async () => {
  mockGet.mockImplementationOnce(async () => { mockProject = { id: 'core:test', openedAt: 1, openEpoch: 2 }; return { ok: true, data: { samples: 64 } }; });
  expect(await run({ samples: 64 })).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING', errorDetails: { applied: true, persisted: true } });
  expect(mockSet).toHaveBeenCalledTimes(1);
});
it('unavailable on a subsequent request does not claim earlier uncertainty resolved', async () => {
  mockSet.mockResolvedValueOnce({ ok: false, errorCode: 'SETTINGS_COMMIT_UNCERTAIN', details: { applied: false, persisted: 'unknown' } });
  const first = await run({ samples: 64 });
  mockSet.mockResolvedValueOnce({ ok: false, errorCode: 'SETTINGS_UNAVAILABLE', details: { applied: false, persisted: false } });
  const second = await run({ samples: 64 });
  expect(first.errorDetails?.persisted).toBe('unknown');
  expect(second.remediation?.fix).toContain('does not resolve earlier uncertain writes');
});
