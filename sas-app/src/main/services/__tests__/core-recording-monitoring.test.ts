/** @jest-environment node */
const mockStart = jest.fn();
const mockStop = jest.fn();
const mockGetEngine = jest.fn();
const mockForbidden = jest.fn(() => { throw new Error('Legacy/capture access forbidden'); });
let mockProject: { id: string; openedAt: number; openEpoch: number } | null;
let mockClosing = false;
let mockOpening = false;
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: () => mockGetEngine() }));
jest.mock('../../index', () => ({ store: { get: () => mockForbidden(), set: () => mockForbidden() } }));
jest.mock('../core-project-state', () => ({ getCurrentCoreProject: () => mockProject, isCoreProjectClosing: () => mockClosing, isCoreProjectOpening: () => mockOpening }));
import { CORE_RECORDING_MONITORING_TOOL_HANDLERS } from '../../tools/core/core-recording-monitoring-handlers';
const engine = { startInputMonitoring: mockStart, stopInputMonitoring: mockStop,
  startRecording: mockForbidden, stopRecording: mockForbidden, listInputDevices: mockForbidden,
  getCurrentAudioInputDevice: mockForbidden, setAudioInputDevice: mockForbidden };
beforeEach(() => {
  mockStart.mockReset().mockResolvedValue({ ok: true, data: { success: true } });
  mockStop.mockReset().mockResolvedValue({ ok: true, data: { success: true } });
  mockGetEngine.mockReset().mockResolvedValue(engine);
  mockForbidden.mockClear();
  mockProject = { id: 'core:test', openedAt: 1, openEpoch: 1 };
  mockClosing = false; mockOpening = false;
});
afterEach(() => { expect(mockForbidden).not.toHaveBeenCalled(); });
describe.each(['input_monitoring_start', 'input_monitoring_stop'])('%s core adapter', action => {
  const tool = CORE_RECORDING_MONITORING_TOOL_HANDLERS[action];
  const rpc = action === 'input_monitoring_start' ? mockStart : mockStop;
  it('only acknowledges exact success without inventing state or events', async () => {
    const result = await tool({});
    expect(result).toMatchObject({ success: true, changes: { acknowledged: true } });
    expect(result.changes).toEqual({ acknowledged: true });
    expect(result.events).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(action === 'input_monitoring_start' ? mockStop : mockStart).not.toHaveBeenCalled();
  });
  it.each([null, {}, { success: 1 }, { success: 'true' }, { success: false }, { success: true, refused: 'busy' }, { success: true, refused: false }])('rejects malformed/refused successful envelope %j', async data => {
    rpc.mockResolvedValue({ ok: true, data });
    const result = await tool({});
    expect(result.success).toBe(false);
    expect(result.changes).toBeUndefined();
    expect(result.events).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('rejects missing reply data', async () => {
    rpc.mockResolvedValue({ ok: true });
    expect(await tool({})).toMatchObject({ success: false, error: 'INVALID_ENGINE_RESPONSE' });
  });
  it.each([
    { ok: false, error: 'No such method', errorCode: 'METHOD_NOT_FOUND' },
    { ok: true, data: { success: false, error: 'No such method', errorCode: 'METHOD_NOT_FOUND' } },
  ])('preserves refusal reason and feature remediation %j', async reply => {
    rpc.mockResolvedValue(reply);
    expect(await tool({})).toMatchObject({ success: false, message: 'No such method', error: 'METHOD_NOT_FOUND', remediation: { category: 'engine_feature_unavailable', retryable: false } });
  });
  it('preserves INVALID_PARAMS remediation', async () => {
    rpc.mockResolvedValue({ ok: false, error: 'invalid id', errorCode: 'INVALID_PARAMS' });
    expect(await tool({})).toMatchObject({ success: false, message: 'invalid id', remediation: { category: 'validation_failed' } });
  });
  it('preserves explicit refusal reason even alongside success true', async () => {
    rpc.mockResolvedValue({ ok: true, data: { success: true, refused: 'input unavailable' } });
    expect(await tool({})).toMatchObject({ success: false, message: 'input unavailable' });
  });
  it('does not retry a transport rejection', async () => {
    rpc.mockRejectedValue(new Error('RPC timed out'));
    expect(await tool({})).toMatchObject({ success: false, message: 'RPC timed out', remediation: { retryable: false } });
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it.each(['opening', 'closing', 'absent'])('refuses %s before engine acquisition', async state => {
    mockOpening = state === 'opening'; mockClosing = state === 'closing';
    if (state === 'absent') mockProject = null;
    expect(await tool({})).toMatchObject({ success: false });
    expect(mockGetEngine).not.toHaveBeenCalled();
  });
});
it('preserves different-device refusal during capture without stopping or selecting input', async () => {
  mockStart.mockResolvedValue({ ok: false, error: 'Cannot switch input device during a recording session' });
  expect(await CORE_RECORDING_MONITORING_TOOL_HANDLERS.input_monitoring_start({ deviceId: 'other' })).toMatchObject({ success: false, message: 'Cannot switch input device during a recording session' });
  expect(mockStart).toHaveBeenCalledWith('other');
  expect(mockStop).not.toHaveBeenCalled();
});
