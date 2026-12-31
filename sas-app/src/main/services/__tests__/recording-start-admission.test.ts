/** @jest-environment node */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { coreState } from './fixtures/core-s4-fake-core';
import { getCurrentCoreProject, notifyCoreProjectMoved, setCurrentCoreProject, updateCurrentCoreProject } from '../core-project-state';
import { CORE_STORE_RECORDING_HOST_HANDLERS as panel } from '../core-recording-host';
import { CORE_STORE_RECORDING_TOOL_HANDLERS as tools } from '../../tools/core/core-recording-store-handlers';
import { _resetCoreRecordingStoreForTesting, reserveRecordingProjectChange, reserveRecordingQuit, startStoreTake } from '../core-recording-store';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => mockEngine,
  peekSharedEngine: () => mockEngine,
  onSharedEngineEvent: () => () => undefined,
}));
jest.mock('../transition-render-lock', () => ({
  yieldBackgroundRender: async () => undefined,
  isTransitionRenderInProgress: () => false,
}));
const mockEngine = {
  getEngineSampleRate: jest.fn(async () => ({ ok: true, data: { sampleRate: 44100 } })),
  captureStoreRecordingPeer() { return this; },
  startStoreRecording: jest.fn(async () => ({ ok: true, data: { sessionId: 'e'.repeat(32) } })),
  stopRecording: jest.fn(async () => ({ ok: false, errorCode: 'NOT_RECORDING' })),
};
const start = () => panel.startTrackRecording({
  projectRef: getCurrentCoreProject()!.id, activeSceneId: null,
  pluginId: 'test', assertAudioCapture: () => undefined,
}, ['fake']);
const tool = () => tools.recording_start({ deviceId: 'fake' });
function delayRate() {
  let resume!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  mockEngine.getEngineSampleRate.mockImplementationOnce(() => new Promise(resolve => {
    resume = () => resolve({ ok: true, data: { sampleRate: 44100 } });
    entered();
  }));
  return { waiting, release: () => resume() };
}
beforeEach(() => { jest.clearAllMocks(); setCurrentCoreProject(coreState()); });
afterEach(() => { _resetCoreRecordingStoreForTesting(); setCurrentCoreProject(null); });
describe('recording start admission', () => {
  it('starts nothing from the panel when Studio may open no input', async () => {
    process.env.SAS_HEADLESS_CONSENT = 'deny:capture';
    try {
      await expect(start()).rejects.toMatchObject({ code: 'AUDIO_CAPTURE_DENIED', message: expect.stringContaining('SAS_HEADLESS_CONSENT=deny:capture') });
    } finally {
      delete process.env.SAS_HEADLESS_CONSENT;
    }
    expect(mockEngine.startStoreRecording).not.toHaveBeenCalled();
  });
  it('reserves the panel before a competing tool can start', async () => {
    const gate = delayRate();
    const pending = start();
    await gate.waiting;
    const other = await tool();
    gate.release();
    await pending;
    expect(other.success).toBe(false);
    expect(mockEngine.startStoreRecording).toHaveBeenCalledTimes(1);
  });
  it('cancels the pending tool on an explicit Stop without an engine call', async () => {
    const gate = delayRate();
    const pending = tool();
    await gate.waiting;
    await tools.recording_stop({});
    gate.release();
    expect((await pending).success).toBe(false);
    expect(mockEngine.startStoreRecording).not.toHaveBeenCalled();
    expect(mockEngine.stopRecording).not.toHaveBeenCalled();
  });
  it.each(['reopen','move'])('refuses the stale panel after %s even with the same final ID', async kind => {
    const gate = delayRate();
    const pending = start();
    await gate.waiting;
    const original = getCurrentCoreProject()!;
    if (kind === 'reopen') {
      setCurrentCoreProject(null);
      setCurrentCoreProject(original);
    } else {
      updateCurrentCoreProject({ id: 'other' });
      notifyCoreProjectMoved('other');
      updateCurrentCoreProject({ id: original.id });
      notifyCoreProjectMoved(original.id);
    }
    gate.release();
    await expect(pending).rejects.toThrow();
    expect(mockEngine.startStoreRecording).not.toHaveBeenCalled();
    expect((await tool()).success).toBe(true);
  });
  it('releases failed preflight and accepts an ordinary project metadata update', async () => {
    mockEngine.getEngineSampleRate.mockRejectedValueOnce(new Error('rate unavailable'));
    await expect(start()).rejects.toThrow('rate unavailable');
    const gate = delayRate();
    const pending = tool();
    await gate.waiting;
    updateCurrentCoreProject({});
    gate.release();
    expect((await pending).success).toBe(true);
    expect(mockEngine.startStoreRecording).toHaveBeenCalledTimes(1);
  });
});

describe('recording admission during project changes', () => {
  it('cannot switch during lookup, a sent Start or a live recording', async () => {
    const gate = delayRate();
    const pending = tool();
    await gate.waiting;
    expect(reserveRecordingProjectChange()).toBeUndefined();
    gate.release();
    expect((await pending).success).toBe(true);
    expect(reserveRecordingProjectChange()).toBeUndefined();
    expect(mockEngine.stopRecording).not.toHaveBeenCalled();
  });

  it('keeps an unanswered Start attached to the original project', async () => {
    mockEngine.startStoreRecording.mockRejectedValueOnce(new Error('no answer'));
    const pending = startStoreTake('core:/p', 'fake', {});
    const rejected = expect(pending).rejects.toThrow('no answer');
    expect(reserveRecordingProjectChange()).toBeUndefined();
    await rejected;
    expect(reserveRecordingProjectChange()).toBeUndefined();
  });

  it('blocks direct and tool Start until the current switch owner releases', async () => {
    const first = reserveRecordingProjectChange()!;
    first();
    const second = reserveRecordingProjectChange()!;
    first();
    expect((await tool()).success).toBe(false);
    expect((await startStoreTake('core:/p', 'fake', {})).ok).toBe(false);
    expect(mockEngine.startStoreRecording).not.toHaveBeenCalled();
    second();
    expect((await tool()).success).toBe(true);
  });
});

describe('recording admission while quitting', () => {
  it('cancels a pending lookup and prevents both start paths until quit cancellation', async () => {
    const gate = delayRate();
    const blocked = tool();
    await gate.waiting;
    const release = reserveRecordingQuit();
    expect(release).toBeDefined();
    expect(reserveRecordingQuit()).toBeUndefined();
    gate.release();
    expect((await blocked).success).toBe(false);
    expect((await tool()).success).toBe(false);
    await expect(start()).rejects.toBeTruthy();
    expect((await startStoreTake('core:/p', 'fake', {})).ok).toBe(false);
    expect(mockEngine.startStoreRecording).not.toHaveBeenCalled();
    release!();
    await start();
    expect(mockEngine.startStoreRecording).toHaveBeenCalledTimes(1);
    expect(reserveRecordingQuit()).toBeUndefined();
    expect(mockEngine.stopRecording).not.toHaveBeenCalled();
  });
  it('does not let a stale cancellation reopen admission', async () => {
    const first = reserveRecordingQuit()!;
    first();
    const second = reserveRecordingQuit()!;
    first();
    expect((await tool()).success).toBe(false);
    second();
    expect((await tool()).success).toBe(true);
  });
  it('holds quit when the recording start has not resolved', async () => {
    const pending = startStoreTake('core:/p', 'fake', {});
    expect(reserveRecordingQuit()).toBeUndefined();
    expect((await pending).ok).toBe(true);
    expect(reserveRecordingQuit()).toBeUndefined();
  });
});
