/**
 * S-555: the core's plugin scan progress (up to 4 a second for minutes) is main-only: never relayed to the renderer
 * and never a state snapshot (core-first-scan.ts relays its own toast view). Same harness as the arrangement-events
 * suite.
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

describe('EngineStateManager — pluginScanProgress (S-555)', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    getEngineStateManager().shutdown();
    await getEngineStateManager().initialize(engine as unknown as EngineClient, win);
  });
  afterEach(() => getEngineStateManager().shutdown());

  it('a scan progress stream sends nothing to the renderer', () => {
    jest.useFakeTimers();
    try {
      send.mockClear();
      for (let i = 0; i < 40; i++) emit('pluginScanProgress', { phase: 'probing', done: i, total: 40, probed: i, elapsedMs: i * 250, path: `/p/${i}.vst3` });
      emit('pluginScanProgress', { phase: 'done', done: 40, total: 40, probed: 40, pruned: 0, elapsedMs: 10000 });
      jest.advanceTimersByTime(1000);
      expect(send).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
