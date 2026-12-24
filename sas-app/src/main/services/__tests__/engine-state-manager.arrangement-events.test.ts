/**
 * EngineStateManager forwards the engine's D-039 / arrangement events
 * (arrangement-rpc.md §6) to the PlaybackRuleEngine mirror — including the
 * handoffs the app did not ask for — and relays them to the renderer (S-059).
 */
jest.mock('electron', () => ({
  app: { getPath: jest.fn().mockReturnValue('/mock'), isPackaged: false, getAppPath: jest.fn().mockReturnValue('/mock') },
  BrowserWindow: jest.fn(),
}));
jest.mock('../../ipc', () => ({
  getDbUuidForEngineTrackId: jest.fn().mockImplementation((id: unknown) => id),
}));
const rules = {
  syncPlayingState: jest.fn(),
  onPlaybackOwnerChanged: jest.fn(),
  syncArrangementPlaying: jest.fn(),
};
jest.mock('../playback-rule-engine', () => ({
  getPlaybackRuleEngine: jest.fn().mockReturnValue(rules),
}));
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: () => Promise.resolve({
  getPerformanceMetrics: () => Promise.resolve({ ok: true, data: { sampleRate: 48_000, outputLatencySamples: 1650, bufferSizeSamples: 512, audioCpuPercent: 1, xrunsSinceLastQuery: 0 } }),
}) }));
jest.mock('../transition-render-lock', () => ({
  isTransitionRenderInProgress: (): boolean => false,
}));
jest.mock('electron-log', () => ({
  transports: { file: { resolvePathFn: null }, console: { format: null } },
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { BrowserWindow } from 'electron';
import type { EngineClient, EngineEvent } from '../../../audio-engine/engine-client';
import { getEngineHealthMonitor } from '../engine-health-monitor';
import { getEngineStateManager } from '../engine-state-manager';

let listener: ((event: EngineEvent) => void) | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const engine: Record<string, any> = {
  onEvent: jest.fn((l: (event: EngineEvent) => void) => { listener = l; return () => { listener = null; }; }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getTrackList: jest.fn<any>().mockResolvedValue({ ok: true, data: [] }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  deckList: jest.fn<any>().mockResolvedValue({ ok: true, data: { decks: [] } }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  projectGetInfo: jest.fn<any>().mockResolvedValue({ ok: true, data: { filePath: '/p.sas' } }),
};
const send = jest.fn();
const win = { webContents: { send }, isDestroyed: jest.fn().mockReturnValue(false) } as unknown as BrowserWindow;

const emit = (eventName: string, params: Record<string, unknown>): void => listener?.({ eventName, params });

describe('EngineStateManager — arrangement events (D-039 mirror)', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    getEngineStateManager().shutdown();
    await getEngineStateManager().initialize(engine as unknown as EngineClient, win);
  });
  afterEach(() => getEngineStateManager().shutdown());

  it('mirrors an owner handoff it did not ask for, and relays it', () => {
    const payload = {
      owner: 'composition', previous: 'arrangement',
      stopped: { transport: false, loopA: false, loopB: false, preview: false, arrangement: true },
      reason: 'deck.play',
    };
    emit('playbackOwnerChanged', payload);
    expect(rules.onPlaybackOwnerChanged).toHaveBeenCalledWith(payload);
    expect(send).toHaveBeenCalledWith('engine:playbackOwnerChanged', payload);
  });

  it('mirrors the arrangement transport (play / stop / build / end)', () => {
    emit('arrangementStateChanged', { property: 'playing', value: true, planId: 'p1' });
    emit('arrangementStateChanged', { property: 'built', value: true, planId: 'p2' });
    emit('arrangementEnded', { positionSeconds: 312 });
    expect(rules.syncArrangementPlaying.mock.calls).toEqual([[true], [false], [false]]);
    expect(send).toHaveBeenCalledWith('engine:arrangementEnded', { positionSeconds: 312 });
  });

  it('S-268: render progress is main-only — never relayed to the renderer, never a state snapshot', () => {
    jest.useFakeTimers();
    try {
      send.mockClear();
      for (let i = 0; i < 50; i++) emit('arrangementRenderProgress', { jobId: 'arr-render-1', output: 0, outputs: 1, progress: i / 50 });
      jest.advanceTimersByTime(1000);
      expect(send).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('relays the v3 build / render / FX-editor events to the renderer without a state snapshot', () => {
    send.mockClear();
    const payloads: Array<[string, Record<string, unknown>]> = [
      ['arrangementBuildProgress', { planId: 'p', done: 1, total: 2 }],
      ['arrangementBuilt', { planId: 'p', pending: false }],
      ['arrangementRenderComplete', { jobId: 'arr-render-1', status: 'done', results: [], errorCode: null, error: null, renderMs: 9 }],
      ['arrangementBusFxEditorClosed', { busKey: 's|p', fxIndex: 0, rawState: 'AAA=' }],
    ];
    for (const [name, payload] of payloads) emit(name, payload);
    expect(send.mock.calls).toEqual(payloads.map(([name, payload]) => [`engine:${name}`, payload]));
    expect(rules.syncArrangementPlaying).not.toHaveBeenCalled();
  });

  it('ignores malformed payloads, and relays the meter stream without a state snapshot', () => {
    emit('playbackOwnerChanged', { owner: 'nobody' });
    expect(rules.onPlaybackOwnerChanged).not.toHaveBeenCalled();
    send.mockClear();
    emit('arrangementLevels', { master: { leftDb: -12, rightDb: -12 }, tracks: {}, buses: {} });
    expect(send.mock.calls.map((c) => c[0])).toEqual(['engine:arrangementLevels']);
  });

  it('tells the line when the sound began to move, and its delay again when the monitor reads another', async () => {
    jest.useFakeTimers();
    const monitor = getEngineHealthMonitor();
    try {
      send.mockClear();
      emit('transportAdvancing', { owner: 'arrangement', positionSeconds: 1, atSample: 48_000, blockFrames: 960, outputLatencySamples: 480 });
      expect(send.mock.calls).toEqual([['arrangement:playback-event', { type: 'advancing', startSeconds: 0.98, positionSeconds: 0.99, latencySeconds: 0.02 }]]);
      monitor.startPolling();
      await jest.advanceTimersByTimeAsync(4100);
      expect(send.mock.calls.slice(1)).toEqual([['arrangement:playback-event', { type: 'latency', latencySeconds: (1650 + 256) / 48_000 }]]);
    } finally {
      monitor.stopPolling();
      jest.useRealTimers();
    }
  });

  it('moves the line by the measured delay at once, and tells nothing again when the monitor reads the same', async () => {
    jest.useFakeTimers();
    const monitor = getEngineHealthMonitor();
    try {
      emit('transportAdvancing', { owner: 'arrangement', positionSeconds: 1, atSample: 48_000, blockFrames: 512, outputLatencySamples: 512 });
      send.mockClear();
      emit('outputLatencyChanged', { outputLatencySamples: 1650, blockFrames: 512, sampleRate: 48_000 });
      const told = [['arrangement:playback-event', { type: 'latency', latencySeconds: (1650 + 256) / 48_000 }]];
      expect(send.mock.calls).toEqual(told);
      monitor.startPolling();
      await jest.advanceTimersByTimeAsync(4100);
      expect(send.mock.calls).toEqual(told);
    } finally {
      monitor.stopPolling();
      jest.useRealTimers();
    }
  });
});
