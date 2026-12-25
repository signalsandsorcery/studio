/**
 * @jest-environment node
 *
 * S-866 A1+A2: store-backed recording is a lab switch (store-recording-lab.ts). Off, the default and every shipped run,
 * the recorder's host methods answer the preview's words (D-714) exactly as before. On (`SAS_STORE_RECORDING=1`),
 * they route to the core handlers, which record into the core's recording store, and the host capabilities stop
 * listing them as refused.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockStore = { starts: [] as unknown[][] };
/** The engine's input: what was asked of it, and whether it opens. */
const mockInput = { calls: [] as unknown[][], opens: true, open: false };
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    getEngineSampleRate: async () => ({ ok: true, data: { sampleRate: 44_100 } }),
    listInputDevices: async () => ({ ok: true, data: { devices: [] } }),
    getRecordingInputLevel: async () => ({ ok: true, data: { peakDb: -120, peakLinear: 0, clipped: false, active: mockInput.open } }),
    startInputMonitoring: async (deviceId: string) => {
      mockInput.calls.push(['open', deviceId]);
      mockInput.open = mockInput.opens;
      return mockInput.opens ? { ok: true } : { ok: false, error: 'Another app is using the microphone.' };
    },
    stopInputMonitoring: async () => { mockInput.calls.push(['close']); mockInput.open = false; return { ok: true }; },
  }),
  onSharedEngineEvent: () => () => undefined,
}));
jest.mock('../core-recording-store', () => ({
  reserveStoreStart: (projectId: string) => ({ projectId, current: () => true, release: () => undefined }),
  startStoreTake: async (...a: unknown[]) => {
    mockStore.starts.push(a);
    return { ok: true, data: { sessionId: 'a'.repeat(32) } };
  },
  waitedForSong: async () => false,
  stopTakeForPanel: async () => ({ ok: true, data: { finalChunkPath: '/x/chunk-1.wav', durationMs: 1000 } }),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { __resetInputUseForTesting } from '../../../audio-engine/input-use';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { dispatchCoreHostMethod, type CoreHostCall } from '../core-host-methods';
import { gateHostMethod } from '../project-write-gate';
import { coreUnsupportedHostMethods, previewRefusedHostMethods } from '../host-capabilities';
import { setCurrentCoreProject } from '../core-project-state';
import { coreState } from './fixtures/core-s4-fake-core';
import { PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { RECORDING_PREVIEW_MESSAGE } from '../../../shared/preview/preview-limitations';
import { STORE_RECORDING_ENV, STORE_RECORDING_HOST_METHODS } from '../store-recording-lab';

const RECORDER = '@signalsandsorcery/recorder';

function call(patch: Partial<CoreHostCall> = {}): CoreHostCall {
  return { pluginId: RECORDER, activeSceneId: null, projectRef: PROJECT_REF_ID, assertAudioCapture: () => undefined, ...patch };
}

beforeEach(() => {
  process.env[STORE_RECORDING_ENV] = '0';
  mockStore.starts = [];
  Object.assign(mockInput, { calls: [], opens: true, open: false });
  __resetInputUseForTesting();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

const ISOLATED_AT_START = process.env.SAS_REQUIRE_ISOLATED_HOME;

afterEach(() => {
  process.env[STORE_RECORDING_ENV] = '0';
  if (ISOLATED_AT_START === undefined) delete process.env.SAS_REQUIRE_ISOLATED_HOME;
  else process.env.SAS_REQUIRE_ISOLATED_HOME = ISOLATED_AT_START;
  setCurrentCoreProject(null);
  jest.restoreAllMocks();
});

describe('off (SAS_STORE_RECORDING=0, the opt-out)', () => {
  it('the recorder methods are refused in the preview words, listed as refused', async () => {
    for (const m of STORE_RECORDING_HOST_METHODS) {
      expect(classifyHostMethodForCore(m)).toMatchObject({ core: 'unsupported', family: 'recording' });
      await expect(gateHostMethod(RECORDER, m)).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED', message: RECORDING_PREVIEW_MESSAGE });
    }
    expect(previewRefusedHostMethods()).toEqual(expect.arrayContaining([...STORE_RECORDING_HOST_METHODS]));
    expect(coreUnsupportedHostMethods().unsupported).toEqual(expect.arrayContaining([...STORE_RECORDING_HOST_METHODS]));
  });

  it('D-878: "0" opts out; unset or "1" is on (no isolated HOME needed); any other value follows the default', () => {
    process.env[STORE_RECORDING_ENV] = '0';
    expect(classifyHostMethodForCore('startTrackRecording').core).toBe('unsupported');
    delete process.env[STORE_RECORDING_ENV];
    if (process.platform !== 'win32') expect(classifyHostMethodForCore('startTrackRecording').core).toBe('route');
    process.env[STORE_RECORDING_ENV] = '1';
    delete process.env.SAS_REQUIRE_ISOLATED_HOME;
    expect(classifyHostMethodForCore('startTrackRecording').core).toBe('route');
  });
});

describe('on (SAS_STORE_RECORDING=1, a lab run)', () => {
  beforeEach(() => {
    process.env[STORE_RECORDING_ENV] = '1';
    process.env.SAS_REQUIRE_ISOLATED_HOME = '1';
  });

  it('routes the recorder methods; the capabilities no longer list them', async () => {
    for (const m of STORE_RECORDING_HOST_METHODS) {
      expect(classifyHostMethodForCore(m)).toEqual({ core: 'route' });
      await expect(gateHostMethod(RECORDER, m)).resolves.toBe(false);
    }
    for (const m of STORE_RECORDING_HOST_METHODS) {
      expect(previewRefusedHostMethods()).not.toContain(m);
      expect(coreUnsupportedHostMethods().unsupported).not.toContain(m);
    }
  });

  it('startTrackRecording starts a store take at the engine rate, for the project the call started on', async () => {
    setCurrentCoreProject(coreState());
    const p = dispatchCoreHostMethod(call(), 'startTrackRecording', []);
    expect(p).not.toBeNull();
    await p;
    expect(mockStore.starts).toEqual([[PROJECT_REF_ID, '', { channels: 1, bitDepth: 16, sampleRate: 44_100 }, expect.objectContaining({ projectId: PROJECT_REF_ID }), '@signalsandsorcery/recorder']]);
  });

  it('keeps the audioCapture check: a host without it is refused', async () => {
    setCurrentCoreProject(coreState());
    const noCheck = call();
    delete noCheck.assertAudioCapture;
    await expect(dispatchCoreHostMethod(noCheck, 'startTrackRecording', [])).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    await expect(dispatchCoreHostMethod(call({ assertAudioCapture: () => { throw new Error('denied'); } }), 'stopTrackRecording', [])).rejects.toThrow('denied');
    expect(mockStore.starts).toEqual([]);
  });

  it('the input opens before the take; given back without one, it is closed and no take is stopped', async () => {
    setCurrentCoreProject(coreState());
    await expect(dispatchCoreHostMethod(call(), 'prepareTrackRecording', ['mic'])).resolves.toEqual({ active: true });
    expect([mockInput.calls, mockStore.starts]).toEqual([[['open', 'mic']], []]);
    await expect(dispatchCoreHostMethod(call(), 'stopTrackRecording', [])).resolves.toEqual({ finalChunkPath: '', durationMs: 0 });
    await new Promise((done) => { setImmediate(done); });
    expect(mockInput.calls).toEqual([['open', 'mic'], ['close']]);
    await expect(dispatchCoreHostMethod(call(), 'stopTrackRecording', [])).resolves.toMatchObject({ durationMs: 1000 });
  });

  it("an input that does not open is an answer with the engine's reason, and the audioCapture check stays", async () => {
    setCurrentCoreProject(coreState());
    mockInput.opens = false;
    await expect(dispatchCoreHostMethod(call(), 'prepareTrackRecording', [])).resolves.toEqual({ active: false, reason: 'Another app is using the microphone.' });
    const before = mockInput.calls.length;
    await expect(dispatchCoreHostMethod(call({ assertAudioCapture: () => { throw new Error('denied'); } }), 'prepareTrackRecording', [])).rejects.toThrow('denied');
    expect(mockInput.calls).toHaveLength(before);
  });

  it('stopTrackRecording answers the legacy shape', async () => {
    setCurrentCoreProject(coreState());
    await expect(dispatchCoreHostMethod(call(), 'stopTrackRecording', [])).resolves.toEqual({ finalChunkPath: '/x/chunk-1.wav', durationMs: 1000 });
  });
});
