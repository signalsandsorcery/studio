/** @jest-environment node */
const mockClear = jest.fn();
const mockGetEngine = jest.fn();
const mockLegacyDb = jest.fn(() => { throw new Error('Legacy database forbidden'); });
const mockLegacySettings = jest.fn(() => { throw new Error('Legacy settings forbidden'); });
let mockProject: { id: string; openedAt: number; openEpoch: number } | null;
let mockClosing = false;
let mockOpening = false;
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: () => mockGetEngine() }));
jest.mock('../audio-routing-service', () => ({ readAudioRoutingConfig: () => mockLegacySettings() }));
jest.mock('../core-project-state', () => ({ getCurrentCoreProject: () => mockProject, isCoreProjectClosing: () => mockClosing, isCoreProjectOpening: () => mockOpening }));
import { CORE_RECORDING_CLIP_HOST_HANDLERS } from '../core-recording-clip-clear';
import { CORE_RECORDING_CLIP_TOOL_HANDLERS } from '../../tools/core/core-recording-clip-handlers';
import type { CoreHostCall } from '../core-host-methods';
import { until } from './fixtures/until';
const tool = CORE_RECORDING_CLIP_TOOL_HANDLERS.recording_clear_input_clip_indicator;
const host = CORE_RECORDING_CLIP_HOST_HANDLERS.clearRecordingInputClipIndicator;
function caller(): CoreHostCall {
  return { pluginId: 'recorder', projectRef: 'core:test', activeSceneId: null };
}
function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
beforeEach(() => {
  mockClear.mockReset(); mockGetEngine.mockReset(); mockLegacyDb.mockClear(); mockLegacySettings.mockClear();
  mockProject = { id: 'core:test', openedAt: 1, openEpoch: 1 }; mockClosing = false; mockOpening = false;
  mockGetEngine.mockResolvedValue({ clearRecordingInputClipIndicator: mockClear });
  mockClear.mockResolvedValue({ ok: true, data: { success: true } });
});
afterEach(() => {
  expect(mockLegacyDb).not.toHaveBeenCalled(); expect(mockLegacySettings).not.toHaveBeenCalled();
});
it('host accepts exact acknowledgment and preserves its ungated void contract', async () => {
  await expect(host(caller(), [])).resolves.toBeUndefined();
  expect(mockClear).toHaveBeenCalledTimes(1);
  expect(mockClear).toHaveBeenCalledWith();
});
it('tool acknowledges clearing without claiming that the live signal is now unclipped', async () => {
  const result = await tool({});
  expect(result).toMatchObject({ success: true, changes: { acknowledged: true } });
  expect(result.changes).not.toHaveProperty('clipped');
  expect(result.changes).not.toHaveProperty('monitoring');
});
it.each([
  { ok: true, data: { success: false, error: 'clear refused' } },
  { ok: true, data: {} },
  { ok: true },
  { ok: true, data: { success: 'true' } },
])('never reports successful clearing for invalid/refused acknowledgment %j', async reply => {
  mockClear.mockResolvedValue(reply);
  await expect(host(caller(), [])).rejects.toBeInstanceOf(Error);
  expect(await tool({})).toMatchObject({ success: false });
});
it('preserves typed RPC refusal and never retries', async () => {
  mockClear.mockResolvedValue({ ok: false, errorCode: 'NOT_AVAILABLE', error: 'clear unavailable' });
  expect(await tool({})).toMatchObject({ success: false, error: 'NOT_AVAILABLE' });
  expect(mockClear).toHaveBeenCalledTimes(1);
});
it('reports timeout without claiming rollback or retrying the mutation', async () => {
  mockClear.mockResolvedValue({ ok: false, errorCode: 'RPC_TIMEOUT', error: 'may already have been applied' });
  const result = await tool({});
  expect(result).toMatchObject({ success: false, error: 'RPC_TIMEOUT' });
  expect(mockClear).toHaveBeenCalledTimes(1);
});
it('rejects a stale host project before acquiring an engine', async () => {
  await expect(host({ ...caller(), projectRef: 'core:other' }, [])).rejects.toBeInstanceOf(Error);
  expect(mockGetEngine).not.toHaveBeenCalled();
});
it.each(['absent', 'closing', 'opening'])('refuses %s project before sending', async mode => {
  if (mode === 'absent') mockProject = null;
  if (mode === 'closing') mockClosing = true;
  if (mode === 'opening') mockOpening = true;
  expect(await tool({})).toMatchObject({ success: false });
  expect(mockClear).not.toHaveBeenCalled();
});
it('rechecks the project after acquiring an engine, before sending', async () => {
  mockGetEngine.mockImplementationOnce(async () => { mockClosing = true; return { clearRecordingInputClipIndicator: mockClear }; });
  expect(await tool({})).toMatchObject({ success: false });
  expect(mockClear).not.toHaveBeenCalled();
});
it.each(['switch', 'same-path-reopen'])('rejects stale acknowledgment after %s without replay', async mode => {
  const gate = deferred();
  mockClear.mockImplementationOnce(async () => { await gate.promise; return { ok: true, data: { success: true } }; });
  const result = tool({});
  await until(() => mockClear.mock.calls.length, () => 'the clip light was not put out');
  mockProject = { id: mode === 'switch' ? 'core:other' : 'core:test', openedAt: 1, openEpoch: 2 };
  gate.release();
  expect(await result).toMatchObject({ success: false });
  expect(mockClear).toHaveBeenCalledTimes(1);
});

it('does not request audioCapture even when a capability callback would deny it', async () => {
  const deny = jest.fn(() => { throw new Error('Capture denied'); });
  await expect(host({ ...caller(), assertAudioCapture: deny }, [])).resolves.toBeUndefined();
  expect(deny).not.toHaveBeenCalled();
});
it('preserves an in-band failure reason and never reports acknowledged', async () => {
  mockClear.mockResolvedValue({ ok: true, data: { success: false, error: 'clip reset unavailable', errorCode: 'NOT_AVAILABLE' } });
  await expect(host(caller(), [])).rejects.toMatchObject({ code: 'ENGINE_ERROR', message: 'clip reset unavailable', details: { reason: 'NOT_AVAILABLE' } });
  const result = await tool({});
  expect(result).toMatchObject({ success: false, error: 'NOT_AVAILABLE', message: 'clip reset unavailable', remediation: { category: 'engine_feature_unavailable', retryable: false } });
  expect(result.changes).toBeUndefined();
});
it('preserves a thrown timeout code and never replays', async () => {
  const timeout = Object.assign(new Error('Timed out; may have applied'), { errorCode: 'RPC_TIMEOUT' });
  mockClear.mockRejectedValueOnce(timeout);
  expect(await tool({})).toMatchObject({ success: false, error: 'RPC_TIMEOUT', remediation: { retryable: false } });
  expect(mockClear).toHaveBeenCalledTimes(1);
});
it('connection rejection sends no clear command', async () => {
  mockGetEngine.mockRejectedValueOnce(new Error('Disconnected'));
  expect(await tool({})).toMatchObject({ success: false, message: 'Disconnected' });
  expect(mockClear).not.toHaveBeenCalled();
});
it('host rejects a post-send project change with honest sent status', async () => {
  mockClear.mockImplementationOnce(async () => { mockClosing = true; return { ok: true, data: { success: true } }; });
  await expect(host(caller(), [])).rejects.toMatchObject({ code: 'NO_PROJECT', details: { reason: 'PROJECT_CHANGED_WHILE_WAITING', sent: true, retryable: false } });
  expect(mockClear).toHaveBeenCalledTimes(1);
});
it('a read-only document still permits a session latch clear', async () => {
  mockProject = Object.assign({ id: 'core:test', openedAt: 1, openEpoch: 1 }, { readOnly: true });
  expect(await tool({})).toMatchObject({ success: true, changes: { acknowledged: true } });
});
it('the headless tool covers both the existing host and IPC method', async () => {
  const { HOST_METHOD_TOOL_MAP, EXCLUDED_HOST_METHODS } = await import('../../tools/plugin-host-coverage-ledger');
  const { CHANNEL_TOOL_MAP, EXCLUDED_CHANNELS } = await import('../../tools/tool-coverage-ledger');
  expect(HOST_METHOD_TOOL_MAP.clearRecordingInputClipIndicator).toEqual({ tools: ['recording_clear_input_clip_indicator'], kind: 'mutating' });
  expect(EXCLUDED_HOST_METHODS).not.toHaveProperty('clearRecordingInputClipIndicator');
  expect(CHANNEL_TOOL_MAP['audioDevice:clearInputClipIndicator']).toEqual({ tools: ['recording_clear_input_clip_indicator'], kind: 'mutating' });
  expect(EXCLUDED_CHANNELS).not.toHaveProperty('audioDevice:clearInputClipIndicator');
});
