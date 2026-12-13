/**
 * S-468 H1 / H2: the engine client checks the shape of ok replies (reply-schemas.ts) and logs error
 * replies (rate-limited). Every "C++ reply" fixture below is the exact shape the shipped engine's
 * reply builder produces (cited in reply-schemas.ts), so the legacy path is proven unchanged.
 */
import { EngineClientCore, __resetEngineErrorLogForTesting } from '../engine-client-core';
import type { BridgeResult } from '../bridge-interface';
import { REPLY_SHAPE, __resetReplyShapeLogForTesting, checkReply } from '../reply-schemas';

class TestEngine extends EngineClientCore {
  call<T>(method: string, params?: Record<string, unknown>): Promise<BridgeResult<T>> {
    return this.callMethod<T>(method, params);
  }
  callTimed<T>(method: string, params?: Record<string, unknown>): Promise<BridgeResult<T>> {
    return this.callMethodWithTimeout<T>(method, params, 1000);
  }
  read<T>(method: string): Promise<BridgeResult<T>> {
    return this.callCoalescedRead<T>(method);
  }
}

function reply(eng: TestEngine, result: unknown): void {
  (eng as unknown as { sendRequest: () => Promise<unknown> }).sendRequest = async () => ({ jsonrpc: '2.0', id: 1, result });
}

function errorReply(eng: TestEngine, error: { code: number; message: string; data?: unknown }): void {
  (eng as unknown as { sendRequest: () => Promise<unknown> }).sendRequest = async () => ({ jsonrpc: '2.0', id: 1, error });
}

const cppScanEntry = {
  pluginId: 'VST3-Surge XT-abc', name: 'Surge XT', manufacturer: 'Surge Synth Team', type: 'vst3',
  category: 'Instrument|Synth', numInputs: 0, numOutputs: 2, isSynth: true, version: '1.3.1',
};
const cppListEntry = { index: 0, name: 'Surge XT', type: 'vst3', pluginId: '1042', enabled: true, hasState: true, identifier: 'VST3-Surge XT-abc' };
const cppRender = {
  cancelled: false, errorCode: '', cut: false, tailPath: '', passes: 1, success: true, outputPath: '/x.wav',
  errorMessage: '', durationSeconds: 8, fileSizeBytes: 100, peakDb: -6.2, rmsDb: -18, clippedSamplesBefore: 0,
  peakLimitApplied: false, appliedTrimDb: 0, missingSourceFiles: [],
};

let errSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
let logSpy: jest.SpyInstance;
beforeEach(() => {
  __resetReplyShapeLogForTesting();
  __resetEngineErrorLogForTesting();
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  errSpy.mockRestore();
  warnSpy.mockRestore();
  logSpy.mockRestore();
});

describe('H1: every C++ reply shape passes unchanged', () => {
  const cases: Array<[string, unknown]> = [
    ['plugin.scan', [cppScanEntry]],
    ['plugin.list', [cppListEntry, { index: 1, name: 'Reverb', type: 'internal', pluginId: '7', enabled: false, hasState: true, dormant: true }]],
    ['scene.info', { id: '1095', name: 'Verse', muted: false, solo: false, trackIds: ['1101', '1102'] }],
    ['plugin.load', 2],
    ['panelBus.loadFx', { index: 0 }],
    ['scene.renderOnly', cppRender],
    ['scene.renderOnly', { ...cppRender, success: false, errorMessage: 'no tracks' }],
    ['audio.listDevices', { devices: [{ id: 'd1', name: 'MacBook Speakers', isDefault: true, isEnabled: true }] }],
    ['plugin.getStateDigests', { algorithm: 'sha256', tracks: [{ trackId: '5', plugins: [{ index: 0, rawDigest: 'ab', bytes: 3 }] }, { trackId: '9', error: 'track not found' }] }],
    ['transport.getPosition', 12.5],
    ['scene.getVolume', { volumeDb: -3 }],
  ];
  it.each(cases)('%s', async (method: string, result: unknown) => {
    const eng = new TestEngine();
    reply(eng, result);
    await expect(eng.call(method)).resolves.toEqual({ ok: true, data: result });
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('an unchecked method passes anything through, as before', async () => {
    const eng = new TestEngine();
    reply(eng, { anything: [1, 2] });
    await expect(eng.call('track.setVolume')).resolves.toEqual({ ok: true, data: { anything: [1, 2] } });
  });
});

describe('H1: a read in the wrong shape fails with REPLY_SHAPE', () => {
  const cases: Array<[string, unknown, string]> = [
    ['transport.getPosition', { position: 0, bpm: 120 }, ''],
    ['scene.getVolume', {}, 'volumeDb'],
    ['audio.listDevices', [{ id: 'd1', name: 'x' }], ''],
    ['plugin.getStateDigests', { digests: [] }, 'tracks'],
    ['scene.info', { id: '1', name: 'A', muted: false, solo: false }, 'trackIds'],
    ['plugin.list', [{ index: 0, name: 'Surge XT' }], '0.type'],
    ['plugin.scan', { plugins: [] }, ''],
    ['scene.renderOnly', { success: true, outputPath: '/x.wav' }, ''],
  ];
  it.each(cases)('%s', async (method: string, result: unknown, path: string) => {
    const eng = new TestEngine();
    reply(eng, result);
    const res = await eng.call(method);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(REPLY_SHAPE);
    expect(res.details).toEqual(expect.objectContaining({ method, path }));
  });

  it('callMethodWithTimeout checks too (plugin.scan, scene.renderOnly go through it)', async () => {
    const eng = new TestEngine();
    reply(eng, { success: true });
    const res = await eng.callTimed('scene.renderOnly');
    expect(res.errorCode).toBe(REPLY_SHAPE);
  });

  it('logs a mismatch once per method', async () => {
    const eng = new TestEngine();
    reply(eng, {});
    await eng.call('scene.getVolume');
    await eng.call('scene.getVolume');
    const lines = errSpy.mock.calls.filter((c: unknown[]) => String(c[0]).includes('reply shape scene.getVolume'));
    expect(lines).toHaveLength(1);
  });
});

describe('H1: normalised, never failed', () => {
  it('plugin.scan drops an entry with no name and fills a missing manufacturer, keeping the rest', () => {
    const r = checkReply('plugin.scan', [cppScanEntry, { pluginId: 'x', name: null, type: 'vst3' }, { ...cppScanEntry, pluginId: 'y', manufacturer: null }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toEqual([cppScanEntry, { ...cppScanEntry, pluginId: 'y', manufacturer: '' }]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('dropped 1 malformed entry'));
  });

  it('scene.info numeric track ids become strings (the scene-delete ghost trap)', () => {
    const r = checkReply('scene.info', { id: '1', name: 'A', muted: false, solo: false, trackIds: [5, '6'] });
    expect(r).toEqual({ ok: true, data: { id: '1', name: 'A', muted: false, solo: false, trackIds: ['5', '6'] } });
  });

  it('plugin.load {index} becomes the bare index; panelBus.loadFx bare number becomes {index}', () => {
    expect(checkReply('plugin.load', { index: 3 })).toEqual({ ok: true, data: 3 });
    expect(checkReply('panelBus.loadFx', 4)).toEqual({ ok: true, data: { index: 4 } });
  });
});

describe('H2: error replies are logged, rate-limited', () => {
  it('logs [EngineCalls] error <method> <code> once per window (an unserved method: a log line, not a warning)', async () => {
    const eng = new TestEngine();
    errorReply(eng, { code: -32601, message: 'Method not found: scene.getLevels' });
    await eng.call('scene.getLevels');
    await eng.call('scene.getLevels');
    await eng.call('scene.getLevels');
    expect(warnSpy).not.toHaveBeenCalled();
    const lines = logSpy.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith('[EngineCalls] error scene.getLevels METHOD_NOT_FOUND'));
    expect(lines).toHaveLength(1);
  });

  it('logs from callMethodWithTimeout as well, with the typed code', async () => {
    const eng = new TestEngine();
    errorReply(eng, { code: -32603, message: 'boom', data: { errorCode: 'INTERNAL_ERROR' } });
    await eng.callTimed('plugin.scan');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[EngineCalls] error plugin.scan INTERNAL_ERROR'));
  });
});
