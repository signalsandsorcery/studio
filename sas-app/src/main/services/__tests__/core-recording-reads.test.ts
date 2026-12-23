/** @jest-environment node */
const mockEngine = {
  listInputDevices: jest.fn(), getCurrentAudioInputDevice: jest.fn(), getRecordingInputLevel: jest.fn(),
  getRecordingLatencyOffsetSamples: jest.fn(), getCurrentAudioDevice: jest.fn(),
  canRecordWithRouting: jest.fn(), getEngineSampleRate: jest.fn(), getAudioDeviceCapabilities: jest.fn(),
};
const mockGetEngine = jest.fn();
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: () => mockGetEngine() }));
const mockDatabase = jest.fn(() => { throw new Error('Legacy DB forbidden'); });
const mockLegacyBinding = jest.fn(() => { throw new Error('Legacy binding forbidden'); });
jest.mock('../../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: () => mockLegacyBinding() } }));
const mockSettings = jest.fn(() => { throw new Error('Legacy settings forbidden'); });
jest.mock('../audio-routing-service', () => ({ readAudioRoutingConfig: () => mockSettings() }));
let mockProject: { id: string; openedAt: number; openEpoch: number } | null;
let mockClosing = false;
let mockOpening = false;
jest.mock('../core-project-state', () => ({ getCurrentCoreProject: () => mockProject, isCoreProjectClosing: () => mockClosing, isCoreProjectOpening: () => mockOpening }));
const mockScene = { id: 'scene-a', lengthBars: 8, meter: { num: 7, den: 8 } };
let mockDocument: object | null;
jest.mock('../core-document-runtime', () => ({ activeCoreDocument: () => mockDocument }));
const mockRenderLocked = jest.fn();
jest.mock('../transition-render-lock', () => ({ isTransitionRenderInProgress: () => mockRenderLocked() }));
import { CORE_RECORDING_HOST_HANDLERS as hosts } from '../core-recording-host';
import { CORE_RECORDING_READ_HANDLERS as tools } from '../../tools/core/core-recording-read-handlers';
import { CoreOperationCancelledError, runInCoreOperationGuard } from '../core-operation-guard';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import type { CoreHostCall } from '../core-host-methods';
import { until } from './fixtures/until';

const device = { deviceId: 'mic-1', label: 'Test microphone', isDefault: true, channelCount: 2 };
const level = { peakDb: -12, peakLinear: 0.25, clipped: false, active: true };
const capabilities = { deviceId: 'out-1', name: 'Test output', channelCount: 4, availablePairs: [{ left: 1, right: 2 }, { left: 3, right: 4 }] };
const capture = jest.fn();
function call(extra: Partial<CoreHostCall> = {}): CoreHostCall {
  return { pluginId: 'recorder', projectRef: 'core:test', activeSceneId: 'scene-a', assertAudioCapture: capture, ...extra };
}
function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
beforeEach(() => {
  jest.resetAllMocks();
  mockProject = { id: 'core:test', openedAt: 1, openEpoch: 1 };
  mockClosing = false; mockOpening = false;
  mockDocument = { doc: { project: { tempo: 137, meter: { num: 4, den: 4 }, decks: [{ id: 'loop-a', scenes: [mockScene] }] } } };
  mockGetEngine.mockResolvedValue(mockEngine);
  mockEngine.listInputDevices.mockResolvedValue({ ok: true, data: { devices: [device] } });
  mockEngine.getCurrentAudioInputDevice.mockResolvedValue({ ok: true, data: { deviceId: device.deviceId, label: device.label } });
  mockEngine.getRecordingInputLevel.mockResolvedValue({ ok: true, data: level });
  mockEngine.getRecordingLatencyOffsetSamples.mockResolvedValue({ ok: true, data: { samples: -128 } });
  mockEngine.getCurrentAudioDevice.mockResolvedValue({ ok: true, data: { id: 'out-1', name: 'Test output' } });
  mockEngine.canRecordWithRouting.mockResolvedValue({ ok: true, data: { canRecord: false, reason: 'different_devices_unsynced_clocks' } });
  mockEngine.getEngineSampleRate.mockResolvedValue({ ok: true, data: { sampleRate: 44100 } });
  mockEngine.getAudioDeviceCapabilities.mockResolvedValue({ ok: true, data: capabilities });
  mockRenderLocked.mockReturnValue(true);
});
afterEach(() => {
  expect(mockDatabase).not.toHaveBeenCalled(); expect(mockLegacyBinding).not.toHaveBeenCalled(); expect(mockSettings).not.toHaveBeenCalled();
});

it('routes device reads with the existing tool envelope and SDK metadata', async () => {
  expect(await tools.audio_list_input_devices({})).toMatchObject({ success: true, changes: { devices: { devices: [device] } } });
  expect(await hosts.getAudioInputDevices(call(), [])).toEqual([device]);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(await hosts.getCurrentInputDevice(call(), [])).toEqual(device);
});
it('empty list and unconfigured input are real empty answers, not failures', async () => {
  mockEngine.listInputDevices.mockResolvedValue({ ok: true, data: { devices: [] } });
  expect(await hosts.getAudioInputDevices(call(), [])).toEqual([]);
  mockEngine.getCurrentAudioInputDevice.mockResolvedValue({ ok: true, data: { deviceId: null, label: null } });
  expect(await hosts.getCurrentInputDevice(call(), [])).toBeNull();
});
it('does not invent channel metadata for a vanished configured device', async () => {
  mockEngine.listInputDevices.mockResolvedValue({ ok: true, data: { devices: [] } });
  await expect(hosts.getCurrentInputDevice(call(), [])).rejects.toMatchObject({ details: { reason: 'DEVICE_NOT_FOUND' } });
});
it('preserves signed latency and leaves informational accessors ungated', async () => {
  expect(await hosts.getRecordingLatencyOffsetSamples(call({ assertAudioCapture: undefined }), [])).toBe(-128);
  // S-903 (review MED-1): the input level meter is refused in the preview, so the host serves no getRecordingInputLevel
  expect(hosts.getRecordingInputLevel).toBeUndefined();
  expect(capture).not.toHaveBeenCalled();
});
it.each(['getAudioInputDevices', 'getRecordingTargetInfo'])('%s requires audioCapture before acquiring an engine', async method => {
  capture.mockImplementation(() => { throw new PluginError('CAPABILITY_DENIED', 'Denied'); });
  await expect(hosts[method](call(), [])).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
  await expect(hosts[method](call({ assertAudioCapture: undefined }), [])).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
  expect(mockGetEngine).not.toHaveBeenCalled();
});
it('returns actual meter data without mutation events, including inactive data', async () => {
  expect(await tools.recording_get_input_level({})).toMatchObject({ success: true, changes: level });
  const silent = { peakDb: -120, peakLinear: 0, clipped: false, active: false };
  mockEngine.getRecordingInputLevel.mockResolvedValue({ ok: true, data: silent });
  const result = await tools.recording_get_input_level({});
  expect(result.changes).toEqual(silent); expect(result.events).toBeUndefined();
});
it('capabilities preserve hardware pairs while stating the core routing limit', async () => {
  const result = await tools.audio_get_device_capabilities({ deviceId: 'out-1' });
  expect(result).toMatchObject({ success: true, changes: { capabilities, supportedOutputPairs: [{ left: 1, right: 2 }] } });
  expect(mockEngine.getAudioDeviceCapabilities).toHaveBeenCalledWith('out-1');
});
it('missing device argument never sends a capabilities request', async () => {
  expect(await tools.audio_get_device_capabilities({})).toMatchObject({
    success: false, error: 'INVALID_PARAMS', message: 'deviceId is required.',
    remediation: { category: 'validation_failed', reason: 'deviceId is required.', retryable: false, fix: 'Correct the supplied arguments using the tool schema, then retry.' },
  });
  expect(mockEngine.getAudioDeviceCapabilities).not.toHaveBeenCalled();
});
it.each(['audio_list_input_devices', 'recording_get_input_level', 'audio_get_device_capabilities'])('%s preserves a core refusal', async method => {
  for (const fn of Object.values(mockEngine)) fn.mockResolvedValue({ ok: false, error: 'Unavailable in this core', errorCode: 'NOT_AVAILABLE' });
  expect(await tools[method]({ deviceId: 'out-1' })).toMatchObject({ success: false, error: 'NOT_AVAILABLE' });
});
it.each(Object.keys(hosts))('%s propagates RPC failures rather than fabricating defaults', async method => {
  for (const fn of Object.values(mockEngine)) fn.mockResolvedValue({ ok: false, error: 'Input unavailable', errorCode: 'ENGINE_LOCKED' });
  await expect(hosts[method](call(), [])).rejects.toMatchObject({ details: { reason: 'ENGINE_LOCKED' } });
});
it.each([undefined, {}, { peakDb: NaN, peakLinear: 0, clipped: false, active: false }])('rejects malformed level data %j', async data => {
  mockEngine.getRecordingInputLevel.mockResolvedValue({ ok: true, data });
  expect(await tools.recording_get_input_level({})).toMatchObject({ success: false, error: 'INVALID_ENGINE_RESPONSE' });
});
it('rejects malformed list, capabilities, and latency responses', async () => {
  mockEngine.listInputDevices.mockResolvedValue({ ok: true, data: { devices: [{}] } });
  expect(await tools.audio_list_input_devices({})).toMatchObject({ success: false, error: 'INVALID_ENGINE_RESPONSE' });
  mockEngine.getAudioDeviceCapabilities.mockResolvedValue({ ok: true, data: { ...capabilities, availablePairs: [null] } });
  expect(await tools.audio_get_device_capabilities({ deviceId: 'out-1' })).toMatchObject({ success: false, error: 'INVALID_ENGINE_RESPONSE' });
  mockEngine.getRecordingLatencyOffsetSamples.mockResolvedValue({ ok: true, data: { samples: NaN } });
  await expect(hosts.getRecordingLatencyOffsetSamples(call(), [])).rejects.toMatchObject({ details: { reason: 'INVALID_ENGINE_RESPONSE' } });
});
it('target info uses document tempo and scene meter, real sample rate and compatibility', async () => {
  expect(await hosts.getRecordingTargetInfo(call(), [])).toEqual({ engineSampleRate: 44100, sceneId: 'scene-a', isRenderLocked: true, bpm: 137, bars: 8, timeSignature: '7/8', canRecordSamplePerfect: false, recordingCompatibilityReason: 'different_devices_unsynced_clocks' });
  expect(mockEngine.canRecordWithRouting).toHaveBeenCalledWith('mic-1', 'out-1');
});
it('no scene stays null, uses project meter, and zero device sample rate is not replaced', async () => {
  mockEngine.getEngineSampleRate.mockResolvedValue({ ok: true, data: { sampleRate: 0 } });
  expect(await hosts.getRecordingTargetInfo(call({ activeSceneId: null }), [])).toMatchObject({ engineSampleRate: 0, sceneId: null, bars: null, timeSignature: '4/4' });
});
it('missing target scene or document never falls back to legacy musical context', async () => {
  await expect(hosts.getRecordingTargetInfo(call({ activeSceneId: 'gone' }), [])).rejects.toMatchObject({ code: 'NO_PROJECT' });
  mockDocument = null;
  await expect(hosts.getRecordingTargetInfo(call(), [])).rejects.toMatchObject({ code: 'NO_PROJECT' });
});
it('refuses absent, mismatched, opening, and closing projects before RPCs', async () => {
  await expect(hosts.getRecordingTargetInfo(call({ projectRef: 'core:other' }), [])).rejects.toMatchObject({ code: 'NO_PROJECT' });
  mockClosing = true;
  expect(await tools.recording_get_input_level({})).toMatchObject({ success: false });
  mockClosing = false; mockOpening = true;
  expect(await tools.recording_get_input_level({})).toMatchObject({ success: false });
  mockOpening = false; mockProject = null;
  expect(await tools.recording_get_input_level({})).toMatchObject({ success: false });
  expect(mockGetEngine).not.toHaveBeenCalled();
});
it.each(['switch', 'reopen', 'closing', 'opening'])('rejects a %s during a pending level RPC', async change => {
  const gate = deferred();
  mockEngine.getRecordingInputLevel.mockImplementationOnce(async () => { await gate.promise; return { ok: true, data: level }; });
  const result = tools.recording_get_input_level({});
  await until(() => mockEngine.getRecordingInputLevel.mock.calls.length, () => 'the input level was not read');
  if (change === 'switch') mockProject = { id: 'core:other', openedAt: 2, openEpoch: 2 };
  if (change === 'reopen') mockProject = { id: 'core:test', openedAt: 1, openEpoch: 2 };
  if (change === 'closing') mockClosing = true;
  if (change === 'opening') mockOpening = true;
  gate.release();
  expect(await result).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' });
});
it('host target stops its multi-read sequence on a project switch', async () => {
  mockEngine.getCurrentAudioInputDevice.mockImplementationOnce(async () => { mockProject = { id: 'core:other', openedAt: 2, openEpoch: 2 }; return { ok: true, data: { deviceId: 'mic-1', label: 'Mic' } }; });
  await expect(hosts.getRecordingTargetInfo(call(), [])).rejects.toBeInstanceOf(CoreOperationCancelledError);
  expect(mockEngine.getCurrentAudioDevice).not.toHaveBeenCalled();
});
it('checks project identity after acquiring the engine and inherits outer guards', async () => {
  mockGetEngine.mockImplementationOnce(async () => { mockClosing = true; return mockEngine; });
  expect(await tools.recording_get_input_level({})).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' });
  expect(mockEngine.getRecordingInputLevel).not.toHaveBeenCalled();
  mockClosing = false;
  const result = await runInCoreOperationGuard(() => { throw new CoreOperationCancelledError('Old caller'); }, () => tools.recording_get_input_level({}));
  expect(result).toMatchObject({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' });
});
it('transport rejection is a failure, not an empty list', async () => {
  mockEngine.listInputDevices.mockRejectedValueOnce(new Error('Disconnected'));
  expect(await tools.audio_list_input_devices({})).toMatchObject({ success: false, message: 'Disconnected' });
});

it('propagates the Rust successful-envelope list refusal to host and tool', async () => {
  mockEngine.listInputDevices.mockResolvedValue({ ok: true, data: { devices: [], refused: 'input device enumeration failed' } });
  await expect(hosts.getAudioInputDevices(call(), [])).rejects.toMatchObject({
    code: 'ENGINE_ERROR', message: 'Input device enumeration refused: input device enumeration failed',
    details: { reason: 'INPUT_DEVICE_LIST_REFUSED' },
  });
  // The current-device host also uses the list; it must not hide the refusal as DEVICE_NOT_FOUND.
  await expect(hosts.getCurrentInputDevice(call(), [])).rejects.toMatchObject({ details: { reason: 'INPUT_DEVICE_LIST_REFUSED' } });
  const result = await tools.audio_list_input_devices({});
  expect(result).toMatchObject({ success: false, error: 'INPUT_DEVICE_LIST_REFUSED', message: 'Input device enumeration refused: input device enumeration failed' });
  expect(result.changes).toBeUndefined();
});
it('a refused field takes precedence over a nonempty device list', async () => {
  mockEngine.listInputDevices.mockResolvedValue({ ok: true, data: { devices: [device], refused: 'incomplete enumeration' } });
  expect(await tools.audio_list_input_devices({})).toMatchObject({ success: false, error: 'INPUT_DEVICE_LIST_REFUSED' });
});
it.each([null, false, '', 42])('rejects malformed explicit device refusal %j', async refused => {
  mockEngine.listInputDevices.mockResolvedValue({ ok: true, data: { devices: [], refused } });
  expect(await tools.audio_list_input_devices({})).toMatchObject({ success: false, error: 'INVALID_ENGINE_RESPONSE' });
});
it('preserves Rust no-output Unknown/zero capabilities without inventing an available pair', async () => {
  const unknown = { deviceId: 'unvalidated-id', name: 'Unknown', channelCount: 0, availablePairs: [] };
  mockEngine.getAudioDeviceCapabilities.mockResolvedValue({ ok: true, data: unknown });
  expect(await tools.audio_get_device_capabilities({ deviceId: 'unvalidated-id' })).toMatchObject({ success: true, changes: { capabilities: unknown, deviceIdValidated: false, supportedOutputPairs: [] } });
});
it('does not claim Rust validates the echoed capabilities device id', async () => {
  mockEngine.getAudioDeviceCapabilities.mockResolvedValue({ ok: true, data: { ...capabilities, deviceId: 'not-a-listed-device' } });
  expect(await tools.audio_get_device_capabilities({ deviceId: 'not-a-listed-device' })).toMatchObject({ success: true, changes: { deviceIdValidated: false } });
});
it('preserves Rust compatibility refusal as data, including its reason', async () => {
  mockEngine.canRecordWithRouting.mockResolvedValue({ ok: true, data: { canRecord: false, reason: 'input_device_not_configured', clockRelation: 'unknown' } });
  expect(await hosts.getRecordingTargetInfo(call(), [])).toMatchObject({ canRecordSamplePerfect: false, recordingCompatibilityReason: 'input_device_not_configured' });
});
it('preserves the platform-assumed compatibility caveat instead of claiming a verified shared clock', async () => {
  mockEngine.canRecordWithRouting.mockResolvedValue({ ok: true, data: { canRecord: true, reason: 'platform_assumed_ok', clockRelation: 'unknown' } });
  expect(await hosts.getRecordingTargetInfo(call(), [])).toMatchObject({ canRecordSamplePerfect: true, recordingCompatibilityReason: 'platform_assumed_ok' });
});

it('preserves an engine INVALID_PARAMS reason while directing the caller to correct arguments', async () => {
  mockEngine.getAudioDeviceCapabilities.mockResolvedValue({ ok: false, errorCode: 'INVALID_PARAMS', error: 'deviceId must be a string' });
  expect(await tools.audio_get_device_capabilities({ deviceId: 'out-1' })).toMatchObject({
    success: false, error: 'INVALID_PARAMS', message: 'deviceId must be a string',
    remediation: { category: 'validation_failed', reason: 'deviceId must be a string', retryable: false },
  });
});

it.each(['audio_list_input_devices', 'audio_get_device_capabilities', 'recording_get_input_level'])('%s refuses missing core admission before acquisition', async name => {
  mockProject = null;
  expect(await tools[name]({ deviceId: 'out-1' })).toMatchObject({ success: false, error: 'NO_PROJECT', remediation: { category: 'no_project_bound' } });
  expect(mockGetEngine).not.toHaveBeenCalled();
});
