/** @jest-environment node */
const mockDevices = jest.fn();
const mockCaps = jest.fn();
const mockLevel = jest.fn();
const mockGetEngine = jest.fn();
const mockForbidden = jest.fn(() => { throw new Error('Legacy access forbidden'); });
let mockProject: { id: string; openedAt: number; openEpoch: number } | null;
let mockClosing = false;
let mockOpening = false;
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: () => mockGetEngine() }));
jest.mock('../../services/core-project-state', () => ({ getCurrentCoreProject: () => mockProject, isCoreProjectClosing: () => mockClosing, isCoreProjectOpening: () => mockOpening }));
jest.mock('../lib/prerequisites', () => ({ requireProjectAsync: () => mockForbidden(), requireTransitionNotRendering: () => mockForbidden() }));
jest.mock('../../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: () => mockForbidden() } }));
jest.mock('../../index', () => ({ store: { get: () => mockForbidden(), set: () => mockForbidden() } }));
jest.mock('../../services/input-calibration-service', () => ({ autoCalibrateInputGain: () => mockForbidden(), probeMicLatency: () => mockForbidden() }));
jest.mock('../../services/agent-consent', () => ({ requireConsent: () => mockForbidden() }));
jest.mock('../../services/master-monitor-service', () => ({ syncMonitorChannels: () => mockForbidden() }));
jest.mock('../../services/engine-sample-rate', () => ({ invalidateEngineSampleRateCache: () => mockForbidden() }));
import { audio_list_input_devices, audio_get_device_capabilities } from '../audio-routing-tools';
import { recording_get_input_level } from '../recording-tools';
const device = { deviceId: 'mic', label: 'Mic', channelCount: 2, isDefault: true };
const caps = { deviceId: 'out', name: 'Output', channelCount: 4, availablePairs: [{ left: 1, right: 2 }, { left: 3, right: 4 }] };
const level = { peakDb: -6, peakLinear: 0.5, clipped: false, active: true };
const engine = { listInputDevices: mockDevices, getAudioDeviceCapabilities: mockCaps, getRecordingInputLevel: mockLevel };
beforeEach(() => {
  mockForbidden.mockClear();
  mockGetEngine.mockReset().mockResolvedValue(engine);
  mockDevices.mockReset().mockResolvedValue({ ok: true, data: { devices: [device] } });
  mockCaps.mockReset().mockResolvedValue({ ok: true, data: caps });
  mockLevel.mockReset().mockResolvedValue({ ok: true, data: level });
  mockProject = { id: 'core:test', openedAt: 1, openEpoch: 1 };
  mockClosing = false; mockOpening = false;
});
afterEach(() => { expect(mockForbidden).not.toHaveBeenCalled(); });
const cases = [
  { tool: audio_list_input_devices, rpc: mockDevices, data: { devices: [device] } },
  { tool: audio_get_device_capabilities, rpc: mockCaps, data: caps },
  { tool: recording_get_input_level, rpc: mockLevel, data: level },
];
describe.each(cases)('$tool.name direct handler', ({ tool, rpc, data }) => {
  it('returns validated engine data without legacy admission', async () => {
    const result = await tool.handler({ deviceId: 'out' });
    expect(result.success).toBe(true);
    expect(result.changes).toBeDefined();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('refuses no core before acquiring engine, regardless of legacy binding', async () => {
    mockProject = null;
    const result = await tool.handler({ deviceId: 'out' });
    expect(result).toMatchObject({ success: false, error: 'NO_PROJECT', remediation: { category: 'no_project_bound' } });
    expect(mockGetEngine).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
  it.each(['opening', 'closing'])('refuses %s before acquiring engine', async state => {
    mockOpening = state === 'opening'; mockClosing = state === 'closing';
    expect(await tool.handler({ deviceId: 'out' })).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' });
    expect(mockGetEngine).not.toHaveBeenCalled();
  });
  it.each(['core:other', 'core:test'])('guards acquisition switch/reopen to %s', async id => {
    mockGetEngine.mockImplementationOnce(async () => {
      mockProject = { id, openedAt: 1, openEpoch: 2 }; return engine;
    });
    const result = await tool.handler({ deviceId: 'out' });
    expect(result).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' });
    expect(result.changes).toBeUndefined();
    expect(rpc).not.toHaveBeenCalled();
  });
  it.each(['core:other', 'core:test'])('rejects stale RPC result after switch/reopen to %s', async id => {
    rpc.mockImplementationOnce(async () => {
      mockProject = { id, openedAt: 1, openEpoch: 2 }; return { ok: true, data };
    });
    const result = await tool.handler({ deviceId: 'out' });
    expect(result).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' });
    expect(result.changes).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('retains a bridge failure without inventing empty/silent data', async () => {
    rpc.mockResolvedValue({ ok: false, error: 'device read failed', errorCode: 'DEVICE_READ_FAILED' });
    const result = await tool.handler({ deviceId: 'out' });
    expect(result).toMatchObject({ success: false, error: 'DEVICE_READ_FAILED', message: 'device read failed' });
    expect(result.changes).toBeUndefined();
  });
  it('retains a thrown transport failure without retry', async () => {
    rpc.mockRejectedValue(new Error('transport down'));
    const result = await tool.handler({ deviceId: 'out' });
    expect(result).toMatchObject({ success: false, message: 'transport down' });
    expect(result.changes).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, null, {}])('rejects absent/malformed data %p', async value => {
    rpc.mockResolvedValue({ ok: true, data: value });
    const result = await tool.handler({ deviceId: 'out' });
    expect(result).toMatchObject({ success: false, error: 'INVALID_ENGINE_RESPONSE' });
    expect(result.changes).toBeUndefined();
  });
});
it.each([{ devices: [] }, { devices: [device] }])('rejects explicit device refusal even with devices %j', async ({ devices }) => {
  mockDevices.mockResolvedValue({ ok: true, data: { devices, refused: 'enumeration denied' } });
  const result = await audio_list_input_devices.handler({});
  expect(result).toMatchObject({ success: false, error: 'INPUT_DEVICE_LIST_REFUSED', message: 'Input device enumeration refused: enumeration denied' });
  expect(result.changes).toBeUndefined();
});
it.each([false, null, '', 4])('rejects malformed device refusal %p', async refused => {
  mockDevices.mockResolvedValue({ ok: true, data: { devices: [], refused } });
  expect(await audio_list_input_devices.handler({})).toMatchObject({ success: false, error: 'INVALID_ENGINE_RESPONSE' });
});
it('retains explicit valid empty devices using the accepted core result shape', async () => {
  mockDevices.mockResolvedValue({ ok: true, data: { devices: [] } });
  expect(await audio_list_input_devices.handler({})).toMatchObject({ success: true, changes: { devices: { devices: [] } } });
});
it('retains explicit valid inactive meter data', async () => {
  const inactive = { peakDb: -120, peakLinear: 0, clipped: false, active: false };
  mockLevel.mockResolvedValue({ ok: true, data: inactive });
  expect(await recording_get_input_level.handler({})).toMatchObject({ success: true, changes: inactive });
});
it.each([{ ...level, peakDb: NaN }, { ...level, peakLinear: Infinity }, { ...level, active: 0 }])('rejects malformed level %p', async data => {
  mockLevel.mockResolvedValue({ ok: true, data });
  expect(await recording_get_input_level.handler({})).toMatchObject({ success: false, error: 'INVALID_ENGINE_RESPONSE' });
});
it('retains unknown capabilities without validating the echoed device or inventing a pair', async () => {
  const unknown = { deviceId: 'out', name: 'Unknown', channelCount: 0, availablePairs: [] };
  mockCaps.mockResolvedValue({ ok: true, data: unknown });
  expect(await audio_get_device_capabilities.handler({ deviceId: 'out' })).toMatchObject({ success: true, changes: { capabilities: unknown, deviceIdValidated: false, supportedOutputPairs: [] } });
});
it('reports only the available core-supported output pair', async () => {
  expect(await audio_get_device_capabilities.handler({ deviceId: 'out' })).toMatchObject({ success: true, changes: { deviceIdValidated: false, supportedOutputPairs: [{ left: 1, right: 2 }] } });
});
it.each([undefined, null, '', 1, true, {}])('does not coerce invalid deviceId %p', async deviceId => {
  expect(await audio_get_device_capabilities.handler({ deviceId })).toMatchObject({ success: false, error: 'INVALID_PARAMS', remediation: { category: 'validation_failed' } });
  expect(mockCaps).not.toHaveBeenCalled();
});
it('preserves engine INVALID_PARAMS and its reason', async () => {
  mockCaps.mockResolvedValue({ ok: false, errorCode: 'INVALID_PARAMS', error: 'invalid device argument' });
  expect(await audio_get_device_capabilities.handler({ deviceId: 'out' })).toMatchObject({ success: false, message: 'invalid device argument', remediation: { category: 'validation_failed' } });
});
