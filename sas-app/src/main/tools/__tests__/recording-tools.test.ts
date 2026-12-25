/**
 * recording-tools (Phase 4.3).
 */

const mockLatencySet = jest.fn();
const mockLatencyGet = jest.fn();
const mockLatencyCheck = jest.fn();
const mockEngine = {
  captureCoreRecordingLatencyPeer: jest.fn(),
  clearRecordingInputClipIndicator: jest.fn(),
  getEngineSampleRate: jest.fn(),
  startRecording: jest.fn(),
  stopRecording: jest.fn(),
  startInputMonitoring: jest.fn(),
  stopInputMonitoring: jest.fn(),
  getCurrentAudioInputDevice: jest.fn(),
  getRecordingInputLevel: jest.fn(),
  setRecordingLatencyOffsetSamples: jest.fn(),
};
const mockGetEngine = jest.fn();
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () => mockGetEngine(),
}));
let mockCoreProject: { id: string; openedAt: number; openEpoch: number } | null = null;
jest.mock('../../services/core-project-state', () => ({
  getCurrentCoreProject: () => mockCoreProject,
  isCoreProjectClosing: () => false,
  isCoreProjectOpening: () => false,
}));

jest.mock('electron', () => ({
  app: { getPath: jest.fn(() => '/tmp/userData') },
}));

const mockRequireProjectAsync = jest.fn();
const mockRequireTransitionNotRendering = jest.fn();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => mockRequireProjectAsync(...args),
  requireTransitionNotRendering: (...args: unknown[]) =>
    mockRequireTransitionNotRendering(...args),
}));

// Phase 4: calibration tools delegate to the extracted service and gate the
// mic-recording probe behind per-call consent.
const mockAutoCalibrateInputGain = jest.fn();
const mockProbeMicLatency = jest.fn();
jest.mock('../../services/input-calibration-service', () => ({
  autoCalibrateInputGain: (...args: unknown[]) => mockAutoCalibrateInputGain(...args),
  probeMicLatency: (...args: unknown[]) => mockProbeMicLatency(...args),
}));

const mockRequireConsent = jest.fn();
jest.mock('../../services/agent-consent', () => ({
  requireConsent: (...args: unknown[]) => mockRequireConsent(...args),
}));

// input_set_latency's manual mode persists via the shared electron-store
// (lazy `await import('../index')`, same instance the IPC handler writes).
const mockStoreSet = jest.fn();
jest.mock('../../index', () => ({
  store: { set: (...args: unknown[]) => mockStoreSet(...args) },
}));

import * as path from 'path';
import {
  recording_start,
  recording_stop,
  input_monitoring_start,
  input_monitoring_stop,
  recording_get_input_level,
  recording_clear_input_clip_indicator,
  recordingTools,
  input_set_gain,
  input_set_latency,
} from '../recording-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockGetEngine.mockReset().mockResolvedValue(mockEngine);
  mockCoreProject = null;
  mockLatencyCheck.mockReset();
  mockLatencySet.mockReset().mockImplementation(async () => ({ ok: true, data: { success: true } }));
  mockLatencyGet.mockReset().mockImplementation(async () => ({ ok: true, data: { samples: mockLatencySet.mock.calls.at(-1)?.[0] } }));
  mockEngine.captureCoreRecordingLatencyPeer.mockReset().mockReturnValue({ assertCurrent: mockLatencyCheck, setOnce: mockLatencySet, getOnce: mockLatencyGet });
  mockEngine.clearRecordingInputClipIndicator.mockResolvedValue({ ok: true, data: { success: true } });
  mockRequireProjectAsync.mockResolvedValue({ ok: true, project: { id: 'p1' } });
  mockRequireTransitionNotRendering.mockResolvedValue({ ok: true });
  mockEngine.getEngineSampleRate.mockResolvedValue({ ok: true, data: { sampleRate: 44100 } });
  mockEngine.startRecording.mockResolvedValue({ ok: true });
  mockEngine.stopRecording.mockResolvedValue({
    ok: true,
    data: { finalChunkPath: '/tmp/userData/agent-recordings/take.wav', durationMs: 4200 },
  });
  mockEngine.startInputMonitoring.mockReset().mockResolvedValue({ ok: true, data: { success: true } });
  mockEngine.stopInputMonitoring.mockReset().mockResolvedValue({ ok: true, data: { success: true } });
  mockEngine.getCurrentAudioInputDevice.mockResolvedValue({
    ok: true,
    data: { deviceId: 'mic-1', label: 'Mic' },
  });
  mockEngine.getRecordingInputLevel.mockResolvedValue({
    ok: true,
    data: { peakDb: -8.2, peakLinear: 0.39, clipped: false, active: true },
  });
  mockEngine.setRecordingLatencyOffsetSamples.mockResolvedValue({ ok: true, data: { success: true } });
  mockAutoCalibrateInputGain.mockResolvedValue({ db: 5.5, measuredPeakDb: -11.5, adjusted: true });
  mockProbeMicLatency.mockResolvedValue({
    samples: 384,
    sampleRate: 48000,
    channels: 1,
  });
  mockRequireConsent.mockResolvedValue({ approved: true });
});

describe('recording_start', () => {
  it('is approval-gated metadata-wise and starts at the engine sample rate', async () => {
    expect(recording_start.irreversible).toBe(true);
    const result = await recording_start.handler({});
    expect(result.success).toBe(true);
    expect(mockEngine.startRecording).toHaveBeenCalledWith(
      '',
      // Output dir is path.join(userData, ...), so separators are platform-native.
      path.join('/tmp/userData', 'agent-recordings'),
      { channels: 1, bitDepth: 16, sampleRate: 44100 },
    );
    expect(result.events?.[0]).toMatchObject({ type: 'recording:started' });
  });

  it('refuses while a transition render holds the lock', async () => {
    const errorResult = { success: false, action: 'recording_start', message: 'locked' };
    mockRequireTransitionNotRendering.mockResolvedValue({ ok: false, errorResult });
    const result = await recording_start.handler({});
    expect(result).toBe(errorResult);
    expect(mockEngine.startRecording).not.toHaveBeenCalled();
  });

  it('engine refusal returns retryable engine_unreachable', async () => {
    mockEngine.startRecording.mockResolvedValue({ ok: false, error: 'no input device' });
    const result = await recording_start.handler({});
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('engine_unreachable');
  });
});

describe('recording_stop', () => {
  it('returns the take path with a dsl_sample_add next step + recording:stopped event', async () => {
    const result = await recording_stop.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toEqual({
      filePath: '/tmp/userData/agent-recordings/take.wav',
      durationMs: 4200,
    });
    expect(result.events?.[0]).toMatchObject({ type: 'recording:stopped' });
    expect(result.nextSteps?.[0].mcp).toEqual({
      tool: 'dsl_sample_add',
      args: { filePath: '/tmp/userData/agent-recordings/take.wav' },
    });
  });
});

describe('input monitoring direct public handlers', () => {
  beforeEach(() => { mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 1 }; });
  afterEach(() => {
    expect(mockRequireProjectAsync).not.toHaveBeenCalled();
    expect(mockRequireConsent).not.toHaveBeenCalled();
    expect(mockStoreSet).not.toHaveBeenCalled();
    expect(mockEngine.getCurrentAudioInputDevice).not.toHaveBeenCalled();
    expect(mockEngine.startRecording).not.toHaveBeenCalled();
    expect(mockEngine.stopRecording).not.toHaveBeenCalled();
  });
  it.each([undefined, '', 'mic-1'])('delegates device resolution to the engine for %p', async deviceId => {
    const result = await input_monitoring_start.handler(deviceId === undefined ? {} : { deviceId });
    expect(mockEngine.startInputMonitoring).toHaveBeenCalledWith(deviceId ?? '');
    expect(result).toMatchObject({ success: true, changes: { acknowledged: true } });
    expect(result.events).toBeUndefined();
    expect(result.message).toContain('does not route');
  });
  it('does not claim stop or emit monitoring=false while capture retains the input', async () => {
    const capture = { active: true };
    mockEngine.stopInputMonitoring.mockImplementationOnce(async () => ({ ok: true, data: { success: true } }));
    const result = await input_monitoring_stop.handler({});
    expect(result.changes).toEqual({ acknowledged: true });
    expect(result.events).toBeUndefined();
    expect(result.message).toContain('active recording may keep');
    expect(capture.active).toBe(true);
  });
  it.each([input_monitoring_start, input_monitoring_stop])('$name refuses no-core before acquisition', async tool => {
    mockCoreProject = null;
    expect(await tool.handler({})).toMatchObject({ success: false, error: 'NO_PROJECT' });
    expect(mockGetEngine).not.toHaveBeenCalled();
  });
  it.each([input_monitoring_start, input_monitoring_stop])('$name guards switching and same-path reopen during acquisition', async tool => {
    for (const id of ['core:other', 'core:test']) {
      mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 1 };
      mockGetEngine.mockImplementationOnce(async () => {
        mockCoreProject = { id, openedAt: 1, openEpoch: 2 }; return mockEngine;
      });
      expect(await tool.handler({})).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' });
    }
    expect(mockEngine.startInputMonitoring).not.toHaveBeenCalled();
    expect(mockEngine.stopInputMonitoring).not.toHaveBeenCalled();
  });
  it.each([input_monitoring_start, input_monitoring_stop])('$name reports possible application after RPC without retry', async tool => {
    const rpc = tool === input_monitoring_start ? mockEngine.startInputMonitoring : mockEngine.stopInputMonitoring;
    for (const id of ['core:other', 'core:test']) {
      mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 1 };
      rpc.mockImplementationOnce(async () => {
        mockCoreProject = { id, openedAt: 1, openEpoch: 2 }; return { ok: true, data: { success: true } };
      });
      const result = await tool.handler({});
      expect(result).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING', remediation: { retryable: false } });
      expect(result.message).toContain('may have applied');
      expect(result.changes).toBeUndefined();
      expect(result.events).toBeUndefined();
    }
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(tool === input_monitoring_start ? mockEngine.stopInputMonitoring : mockEngine.startInputMonitoring).not.toHaveBeenCalled();
  });
  it.each([null, 1, false, {}])('rejects invalid device id %p before acquisition', async deviceId => {
    expect(await input_monitoring_start.handler({ deviceId })).toMatchObject({ success: false, error: 'INVALID_PARAMS', remediation: { category: 'validation_failed' } });
    expect(mockGetEngine).not.toHaveBeenCalled();
  });
  it.each([input_monitoring_start, input_monitoring_stop])('$name remains an ungated mutation with no state event', tool => {
    expect(tool.readOnly).not.toBe(true);
    expect(tool.irreversible).not.toBe(true);
    // S-871 ruling (B): the explicit "emits nothing" declaration, with its reason
    expect(tool.emits).toEqual([]);
    expect(typeof tool.emitsNone === 'string' && tool.emitsNone.length > 0).toBe(true);
  });
});

describe('recording_get_input_level', () => {
  beforeEach(() => { mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 1 }; });
  it('returns the live meter reading', async () => {
    const result = await recording_get_input_level.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toEqual({
      peakDb: -8.2,
      peakLinear: 0.39,
      clipped: false,
      active: true,
    });
  });

  it('preserves engine failure without fabricating an inactive reading', async () => {
    mockEngine.getRecordingInputLevel.mockResolvedValue({ ok: false, error: 'down' });
    const result = await recording_get_input_level.handler({});
    expect(result.success).toBe(false);
    expect(result.changes).toBeUndefined();
    expect(result.message).toBe('down');
  });
});

// ── Phase 4: calibration tools ─────────────────────────────────────────────

describe('input_set_gain', () => {
  it('is approval-gated (irreversible) + deferred, and delegates to the calibration service', async () => {
    expect(input_set_gain.irreversible).toBe(true);
    expect(input_set_gain.deferLoading).toBe(true);
    expect(input_set_gain.scope).toBe('project');
    expect(input_set_gain.emits).toContain('input:gain-changed');

    const result = await input_set_gain.handler({});
    expect(result.success).toBe(true);
    expect(mockAutoCalibrateInputGain).toHaveBeenCalledWith({});
    expect(result.changes).toEqual({ db: 5.5, measuredPeakDb: -11.5, adjusted: true });
    expect(result.events?.[0]).toMatchObject({
      type: 'input:gain-changed',
      payload: { gainDb: 5.5 },
    });
  });

  it('passes explicit probe options through to the service', async () => {
    await input_set_gain.handler({ captureMs: 500, targetDb: -9, noiseFloorDb: -60 });
    expect(mockAutoCalibrateInputGain).toHaveBeenCalledWith({
      captureMs: 500,
      targetDb: -9,
      noiseFloorDb: -60,
    });
  });

  it('rejects out-of-range options before probing', async () => {
    const result = await input_set_gain.handler({ targetDb: 3 });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
    expect(mockAutoCalibrateInputGain).not.toHaveBeenCalled();
  });

  it('treats silent input as success with adjusted=false (gain untouched)', async () => {
    mockAutoCalibrateInputGain.mockResolvedValue({
      db: 4,
      measuredPeakDb: -80,
      adjusted: false,
      reason: 'silent input',
    });
    const result = await input_set_gain.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ adjusted: false, reason: 'silent input', db: 4 });
    expect(result.events?.[0]).toMatchObject({ payload: { gainDb: 4 } });
  });

  it('maps a probe failure (previous gain restored by the service) to engine_unreachable', async () => {
    mockAutoCalibrateInputGain.mockResolvedValue({ db: 4, adjusted: false, error: 'device busy' });
    const result = await input_set_gain.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('device busy');
    expect(result.remediation?.category).toBe('engine_unreachable');
  });

  it('refuses while a transition render holds the lock', async () => {
    const errorResult = { success: false, action: 'input_set_gain', message: 'locked' };
    mockRequireTransitionNotRendering.mockResolvedValue({ ok: false, errorResult });
    const result = await input_set_gain.handler({});
    expect(result).toBe(errorResult);
    expect(mockAutoCalibrateInputGain).not.toHaveBeenCalled();
  });
});

describe('input_set_latency direct core manual handler', () => {
  it('asks for approval to play and to listen, not for a number', () => {
    expect(input_set_latency.irreversible).toBe(true);
    expect([{ probe: true }, { probe: 'true' }, { samples: 5 }, { samples: 5, probe: false }].map((p) => input_set_latency.irreversibleWhen!(p))).toEqual([true, true, false, false]);
  });
  beforeEach(() => { mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 1 }; });
  afterEach(() => {
    expect(mockRequireProjectAsync).not.toHaveBeenCalled();
    expect(mockStoreSet).not.toHaveBeenCalled();
    expect(mockRequireConsent).not.toHaveBeenCalled();
    expect(mockProbeMicLatency).not.toHaveBeenCalled();
    expect(mockEngine.setRecordingLatencyOffsetSamples).not.toHaveBeenCalled();
    expect(mockEngine.startRecording).not.toHaveBeenCalled();
  });
  it.each([0, 512, 2147483647])('acknowledges durable manual samples %p without app settings', async samples => {
    const result = await input_set_latency.handler({ samples });
    expect(result).toMatchObject({ success: true, changes: { samples, mode: 'manual', persisted: true } });
    expect(mockLatencySet).toHaveBeenCalledWith(samples);
    expect(mockLatencySet).toHaveBeenCalledTimes(1);
    // S-871 ruling (A): a durable write announces settings:changed (its declared emits), still with no app store write
    expect(result.events).toEqual([expect.objectContaining({ type: 'settings:changed', payload: { key: 'audioDevice.recordingLatencyOffsetSamples' } })]);
  });
  it.each([-1, 1.5, NaN, Infinity, 2147483648, '512', null, true, {}])('rejects samples %p without acquisition', async samples => {
    expect(await input_set_latency.handler({ samples })).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(mockGetEngine).not.toHaveBeenCalled();
  });
  it.each([{ probe: true }, { probe: 'true', captureMs: 400 }, { probe: true, threshold: 0.1 }])('refuses probe %p without capture while recording is off', async params => {
    expect(await input_set_latency.handler(params)).toMatchObject({ success: false, error: 'NOT_AVAILABLE' });
    expect(mockGetEngine).not.toHaveBeenCalled();
  });
  it.each([{}, { samples: 64, probe: true }, { samples: 64, probe: 'false' }])('rejects invalid mode %p', async params => {
    expect(await input_set_latency.handler(params)).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(mockLatencySet).not.toHaveBeenCalled();
  });
  it('refuses no-core before acquisition', async () => {
    mockCoreProject = null;
    expect(await input_set_latency.handler({ samples: 64 })).toMatchObject({ success: false, error: 'NO_PROJECT' });
    expect(mockGetEngine).not.toHaveBeenCalled();
  });
  it.each(['core:other', 'core:test'])('guards switch/reopen during acquisition to %s', async id => {
    mockGetEngine.mockImplementationOnce(async () => { mockCoreProject = { id, openedAt: 1, openEpoch: 2 }; return mockEngine; });
    expect(await input_set_latency.handler({ samples: 64 })).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' });
    expect(mockLatencySet).not.toHaveBeenCalled();
  });
  it.each(['core:other', 'core:test'])('retains durable ACK evidence after switch/reopen to %s', async id => {
    mockLatencySet.mockImplementationOnce(async () => { mockCoreProject = { id, openedAt: 1, openEpoch: 2 }; return { ok: true, data: { success: true } }; });
    const result = await input_set_latency.handler({ samples: 64 });
    expect(result).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING', errorDetails: { applied: true, persisted: true }, remediation: { retryable: false } });
    expect(result.changes).toBeUndefined();
    expect(mockLatencySet).toHaveBeenCalledTimes(1);
    expect(mockLatencyGet).not.toHaveBeenCalled();
  });
  it('preserves B125 uncertain details without recommending replay', async () => {
    const details = { applied: false, persisted: 'unknown', reason: 'disk sync failed', phase: 'DirectorySync' };
    mockLatencySet.mockResolvedValue({ ok: false, errorCode: 'SETTINGS_COMMIT_UNCERTAIN', error: 'disk sync failed', details });
    const result = await input_set_latency.handler({ samples: 64 });
    expect(result).toMatchObject({ success: false, error: 'SETTINGS_COMMIT_UNCERTAIN', errorDetails: details, remediation: { retryable: false } });
    expect(result.message).toBe('disk sync failed');
    expect(result.changes).toBeUndefined();
  });
});

describe('recording_clear_input_clip_indicator', () => {
  beforeEach(() => {
    mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 1 };
    mockRequireProjectAsync.mockResolvedValue({ ok: true, project: { id: 'core:test' } });
  });
  it('is one project-scoped headless mutation and only acknowledges the clear', async () => {
    expect(recordingTools.filter(t => t.name === 'recording_clear_input_clip_indicator')).toHaveLength(1);
    expect(recording_clear_input_clip_indicator.scope).toBe('project');
    expect(recording_clear_input_clip_indicator.deferLoading).toBe(true);
    expect(recording_clear_input_clip_indicator.readOnly).not.toBe(true);
    expect(recording_clear_input_clip_indicator.irreversible).not.toBe(true);
    const result = await recording_clear_input_clip_indicator.handler({});
    expect(result).toMatchObject({ success: true, changes: { acknowledged: true } });
    expect(result.changes).not.toHaveProperty('clipped');
    expect(mockRequireProjectAsync).not.toHaveBeenCalled();
    expect(mockEngine.clearRecordingInputClipIndicator).toHaveBeenCalledTimes(1);
    expect(mockRequireConsent).not.toHaveBeenCalled();
    expect(mockStoreSet).not.toHaveBeenCalled();
    expect(mockEngine.startRecording).not.toHaveBeenCalled();
    expect(mockEngine.startInputMonitoring).not.toHaveBeenCalled();
  });
  it('refuses before RPC when no project is bound', async () => {
    mockCoreProject = null;
    expect(await recording_clear_input_clip_indicator.handler({})).toMatchObject({ success: false, error: 'NO_PROJECT' });
    expect(mockRequireProjectAsync).not.toHaveBeenCalled();
    expect(mockEngine.clearRecordingInputClipIndicator).not.toHaveBeenCalled();
  });
  it.each([{ ok: false, error: 'engine refused' }, { ok: true, data: { success: false } }, { ok: true, data: { success: 1 } }])('does not manufacture successful clearing from %j', async reply => {
    mockEngine.clearRecordingInputClipIndicator.mockResolvedValueOnce(reply);
    expect(await recording_clear_input_clip_indicator.handler({})).toMatchObject({ success: false });
    expect(mockStoreSet).not.toHaveBeenCalled();
  });
});


describe('direct clip-clear ToolDefinition session guards', () => {
  beforeEach(() => {
    mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 1 };
    mockRequireProjectAsync.mockResolvedValue({ ok: true, project: { id: 'core:test' } });
  });
  it('sends zero RPCs when the project switches during engine acquisition', async () => {
    mockGetEngine.mockImplementationOnce(async () => {
      mockCoreProject = { id: 'core:other', openedAt: 2, openEpoch: 2 };
      return mockEngine;
    });
    expect(await recording_clear_input_clip_indicator.handler({})).toMatchObject({
      success: false, error: 'PROJECT_CHANGED_WHILE_WAITING',
      message: 'The project session changed before input clip clear was sent.',
    });
    expect(mockEngine.clearRecordingInputClipIndicator).not.toHaveBeenCalled();
  });
  it('reports possible application without retry when the project switches after RPC', async () => {
    mockEngine.clearRecordingInputClipIndicator.mockImplementationOnce(async () => {
      mockCoreProject = { id: 'core:other', openedAt: 2, openEpoch: 2 };
      return { ok: true, data: { success: true } };
    });
    const result = await recording_clear_input_clip_indicator.handler({});
    expect(result).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING', remediation: { retryable: false } });
    expect(result.message).toContain('may have applied and was not retried');
    expect(result.changes).toBeUndefined();
    expect(mockEngine.clearRecordingInputClipIndicator).toHaveBeenCalledTimes(1);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });
  it('rejects same-path reopening during engine acquisition before sending', async () => {
    mockGetEngine.mockImplementationOnce(async () => {
      mockCoreProject = { id: 'core:test', openedAt: 1, openEpoch: 2 };
      return mockEngine;
    });
    expect(await recording_clear_input_clip_indicator.handler({})).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' });
    expect(mockEngine.clearRecordingInputClipIndicator).not.toHaveBeenCalled();
  });
  it('does not turn a legacy-only admission into an unguarded engine call', async () => {
    mockCoreProject = null;
    mockRequireProjectAsync.mockResolvedValueOnce({ ok: true, project: { id: 'legacy-project' } });
    expect(await recording_clear_input_clip_indicator.handler({})).toMatchObject({ success: false, error: 'NO_PROJECT' });
    expect(mockGetEngine).not.toHaveBeenCalled();
    expect(mockEngine.clearRecordingInputClipIndicator).not.toHaveBeenCalled();
  });
});
