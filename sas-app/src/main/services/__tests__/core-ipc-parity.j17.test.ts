/**
 * @jest-environment node
 *
 * J17 (S-871, D-499 headless parity): the renderer's gated IPC channels on a project of the engine core.
 *
 *  1. The drift guard: every gated channel (shouldGateIpcChannel) whose agent twin (the coverage ledger's tools) runs
 *     on a core project (classifyToolForCore is `native`) is itself core-aware, a refused library write, or named in
 *     CORE_REFUSED_IPC_CHANNELS with its reason. Before J17, 46 such channels were refused while their twins ran.
 *  2. The forks: through the REAL write gate, installed on a fake `ipcMain` as main's index.ts installs it, each
 *     forked handler runs its twin's tool through the registry (the core route) with the person's provenance and the
 *     legacy reply shape, and never the legacy engine or the music DB. A read-only document still runs the session
 *     channels and refuses the document writes.
 *  3. A refused channel names its twin's reason (the tool ledger's family words), not only "not available".
 */
import { LATENCY_CALIBRATION_OFF } from '../../../shared/latency-calibration';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown): void => {
      mockHandlers.set(channel, fn);
    },
    removeHandler: jest.fn(),
    on: jest.fn(),
  },
  app: { getPath: jest.fn().mockReturnValue('/nonexistent'), getVersion: (): string => '0.0.0-test', getName: (): string => 'sas-test', isPackaged: false },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
  shell: { openExternal: jest.fn() },
  dialog: { showMessageBox: jest.fn() },
}));
jest.mock('electron-store', () =>
  jest.fn().mockImplementation(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn(), has: jest.fn(() => false), store: {} }))
);
const mockLegacyEngine = jest.fn((): never => {
  throw new Error('the legacy engine was called on a core project');
});
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: mockLegacyEngine,
  liveSharedEngine: mockLegacyEngine,
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../ipc-handlers/engine-access', () => ({ getEngineForTransport: mockLegacyEngine }));
jest.mock('../../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: (): never => {
    throw new Error('the legacy rule engine ran on a core project');
  },
}));

/** The open core project (core-project-state.ts): `readOnly` flips per test. */
const mockCore: { project: { id: string; mode: string; readOnly: boolean; readOnlyWhy?: string } | null } = { project: null };
jest.mock('../core-project-state', () => {
  const actual = jest.requireActual('../core-project-state') as Record<string, unknown>;
  return {
    ...actual,
    getCurrentCoreProject: () => mockCore.project,
    isCoreProjectOpen: () => mockCore.project !== null,
    isCoreProjectOpening: () => false,
  };
});
/** The registry: what each fork asks of it, and what it answers. */
const mockExecutes: Array<{ name: string; params: Record<string, unknown>; provenance: unknown }> = [];
const mockAnswer: { fn: (name: string) => Record<string, unknown> } = { fn: (name) => ({ success: true, action: name, message: `${name} ok` }) };
jest.mock('../tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      execute: async (name: string, params: Record<string, unknown>, options?: { provenance?: unknown }) => {
        mockExecutes.push({ name, params, provenance: options?.provenance });
        return mockAnswer.fn(name);
      },
    }),
  },
}));

import { ipcMain } from 'electron';
import {
  CORE_AWARE_IPC_CHANNELS,
  CORE_LIBRARY_WRITE_CHANNELS,
  CORE_REFUSED_IPC_CHANNELS,
  coreIpcRefusal,
  installIpcProjectWriteGate,
  shouldGateIpcChannel,
  type IpcHandleRegistrar,
} from '../project-write-gate';
import { CHANNEL_TOOL_MAP, EXCLUDED_CHANNELS } from '../../tools/tool-coverage-ledger';
import { classifyToolForCore } from '../../tools/tool-core-classification';
import { registerTrackHandlers } from '../../ipc-handlers/track';
import { registerAudioDeviceHandlers } from '../../ipc-handlers/audio-device';
import { coreIpcDeckOutput } from '../core-ipc-tool-fork';
import { DECK_B_RETIRED_CODE } from '../../tools/lib/deck-b-retired';
import { RECORDING_PREVIEW_MESSAGE } from '../../../shared/preview/preview-limitations';
import type { BrowserWindow } from 'electron';

installIpcProjectWriteGate(ipcMain as unknown as IpcHandleRegistrar);
registerTrackHandlers();
registerAudioDeviceHandlers({ webContents: { send: jest.fn() }, isDestroyed: () => false } as unknown as BrowserWindow);

const invoke = async (channel: string, ...args: unknown[]): Promise<Record<string, unknown>> => {
  const h = mockHandlers.get(channel);
  if (!h) throw new Error(`no handler for ${channel}`);
  return (await h({}, ...args)) as Record<string, unknown>;
};

/** The gated channels whose agent twin runs on a core project. */
function gatedWithCoreTwin(): string[] {
  const out: string[] = [];
  for (const channel of Object.keys({ ...CHANNEL_TOOL_MAP, ...EXCLUDED_CHANNELS })) {
    if (!shouldGateIpcChannel(channel)) continue;
    const tools = CHANNEL_TOOL_MAP[channel]?.tools ?? [];
    if (tools.some((t) => classifyToolForCore(t).core === 'native')) out.push(channel);
  }
  return out.sort();
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockCore.project = { id: 'core:/lab/j17.sasproject', mode: 'edit', readOnly: false };
  mockExecutes.length = 0;
  mockAnswer.fn = (name) => ({ success: true, action: name, message: `${name} ok` });
  mockLegacyEngine.mockClear();
});

afterEach(() => {
  expect(mockLegacyEngine).not.toHaveBeenCalled();
  mockCore.project = null;
  jest.restoreAllMocks();
});

describe('J17 drift guard: a gated channel whose twin runs on core is core-aware or refused with a reason', () => {
  it('finds the channels to check (the walker is not empty)', () => {
    expect(gatedWithCoreTwin().length).toBeGreaterThan(40);
  });

  it('every gated channel with a core-routed twin is core-aware, a library write, or named with its reason', () => {
    const drift = gatedWithCoreTwin().filter(
      (c) => !CORE_AWARE_IPC_CHANNELS.has(c) && !CORE_LIBRARY_WRITE_CHANNELS.has(c) && !Object.prototype.hasOwnProperty.call(CORE_REFUSED_IPC_CHANNELS, c)
    );
    // A new entry here: fork the handler to its twin's core body (core-ipc-tool-fork.ts) and list it in
    // CORE_AWARE_IPC_CHANNELS, or name it in CORE_REFUSED_IPC_CHANNELS with the reason it stays refused.
    expect(drift).toEqual([]);
  });

  it('CORE_REFUSED_IPC_CHANNELS holds only gated, non-core-aware channels with a reason, and the refusal says it', () => {
    for (const [channel, reason] of Object.entries(CORE_REFUSED_IPC_CHANNELS)) {
      expect(shouldGateIpcChannel(channel)).toBe(true);
      expect(CORE_AWARE_IPC_CHANNELS.has(channel)).toBe(false);
      expect(reason.trim().length).toBeGreaterThan(10);
      expect(coreIpcRefusal(channel)?.message).toContain(reason);
    }
  });

  it('every core-aware channel is a ledgered channel (no stale name)', () => {
    const known = new Set([...Object.keys(CHANNEL_TOOL_MAP), ...Object.keys(EXCLUDED_CHANNELS)]);
    expect([...CORE_AWARE_IPC_CHANNELS].filter((c) => !known.has(c))).toEqual([]);
  });

  it('the dead channels J17 removed stay gone from the ledger (no handler, no preload method)', () => {
    for (const c of [
      'deck-assignment:create',
      'deck-assignment:unload',
      'deck-assignment:unload-deck',
      'render:markStale',
      'render:deleteBySource',
      'render:cleanupStale',
      'sample-track:create',
      'sample-track:create-with-auto-fit',
      'sample-track:update',
      'sample-track:delete',
      'audio-track:delete',
      'bulk-add:generate',
      'project:export',
      'track:clearAllSolo',
      'track:clearAllMute',
      'clipLauncher:setEnabled',
      'clipLauncher:setQuantisation',
      'clipLauncher:stopDeck',
      'clipLauncher:stopAll',
      'clipLauncher:setBPM',
      'clipLauncher:setLoopBars',
      'loop-project:shuffle-preset',
      'loop-project:apply-preset-state',
      'scene:setRenderConfig',
      'scene:reRenderWithConfig',
    ]) {
      expect(CHANNEL_TOOL_MAP[c]).toBeUndefined();
      expect(EXCLUDED_CHANNELS[c]).toBeUndefined();
    }
  });
});

describe('J17 forks: the track rows and the audio device on a core project run their twin tools', () => {
  it.each([
    ['track:setMute', { trackId: 'trk-1', muted: true, deckContext: 'loop-a' }, 'dsl_track_mute', { trackId: 'trk-1', mute: true }],
    ['track:setSolo', { trackId: 'trk-1', solo: false }, 'dsl_track_solo', { trackId: 'trk-1', solo: false }],
    ['track:setVolume', { trackId: 'trk-1', volume: 0.5 }, 'dsl_track_volume', { trackId: 'trk-1', volume: 0.5 }],
    ['track:setPan', { trackId: 'trk-1', pan: -0.25 }, 'dsl_track_pan', { trackId: 'trk-1', pan: -0.25 }],
    ['audioDevice:setRecordingLatencyOffset', { samples: 256 }, 'input_set_latency', { samples: 256 }],
    ['audioDevice:clearInputClipIndicator', undefined, 'recording_clear_input_clip_indicator', {}],
  ])('%s → %s', async (channel, arg, tool, params) => {
    expect(CORE_AWARE_IPC_CHANNELS.has(channel)).toBe(true);
    const r = await invoke(channel, ...(arg === undefined ? [] : [arg]));
    expect(r).toMatchObject({ success: true });
    expect(mockExecutes).toEqual([{ name: tool, params, provenance: 'user' }]);
  });

  it("a refusal carries the tool's words in error (what the renderer shows) and its code in errorCode", async () => {
    mockAnswer.fn = (name) => ({ success: false, action: name, message: 'Track not found: ghost', error: 'track_not_found' });
    const r = await invoke('track:setMute', { trackId: 'ghost', muted: true });
    expect(r).toEqual({ success: false, error: 'Track not found: ghost', errorCode: 'track_not_found', message: 'Track not found: ghost' });
  });

  it.each(['audioDevice:startInputMonitoring', 'audioDevice:stopInputMonitoring'])(
    'S-903 (review MED-1): %s is refused at the gate in the preview words; no tool runs, no microphone opens',
    async (channel) => {
      const r = await invoke(channel, { deviceId: 'in-1' });
      expect(mockExecutes).toEqual([]);
      expect(r).toMatchObject({ success: false, errorCode: 'unsupported_in_core_project', error: RECORDING_PREVIEW_MESSAGE });
    }
  );

  it('Calibrate is refused at the gate and says why; no tool runs, no microphone opens', async () => {
    const r = await invoke('audioRouting:probeMicLatency', {});
    expect(mockExecutes).toEqual([]);
    expect(r).toMatchObject({ success: false, errorCode: 'unsupported_in_core_project', error: LATENCY_CALIBRATION_OFF });
  });

  it('a read-only document still runs the session channels and refuses the document writes before the handler', async () => {
    mockCore.project = { id: 'core:/lab/j17.sasproject', mode: 'read-only', readOnly: true, readOnlyWhy: 'opened read-only' };
    expect(await invoke('audioDevice:setRecordingLatencyOffset', { samples: 64 })).toMatchObject({ success: true });
    expect(await invoke('audioDevice:clearInputClipIndicator')).toMatchObject({ success: true });
    expect(mockExecutes.map((e) => e.name)).toEqual(['input_set_latency', 'recording_clear_input_clip_indicator']);
    mockExecutes.length = 0;
    expect(await invoke('track:setVolume', { trackId: 'trk-1', volume: 0.2 })).toMatchObject({ success: false, errorCode: 'read_only_project' });
    expect(mockExecutes).toEqual([]);
  });

  it('every forked channel is core-aware; the session ones are read-only safe, the document writes are not', () => {
    for (const c of ['deck:setOutputDevice', 'scene:setLoopRange', 'masterMonitor:loadFx', 'masterMonitor:removeFx', 'masterMonitor:moveFx', 'masterMonitor:setFxEnabled', 'settings:set']) {
      expect(CORE_AWARE_IPC_CHANNELS.has(c)).toBe(true);
    }
    mockCore.project = { id: 'core:/lab/j17.sasproject', mode: 'read-only', readOnly: true };
    for (const c of ['deck:setOutputDevice', 'scene:setLoopRange', 'masterMonitor:loadFx', 'settings:set', 'audioDevice:clearInputClipIndicator', 'arrangement:transitions:choose', 'arrangement:transitions:remove']) {
      expect(coreIpcRefusal(c)).toBeNull();
    }
    for (const c of ['track:setMute', 'track:setSolo', 'track:setPan', 'anchorMix:apply', 'arrangement:transitions:make']) {
      expect(CORE_AWARE_IPC_CHANNELS.has(c)).toBe(true);
      expect(coreIpcRefusal(c)).toMatchObject({ errorCode: 'read_only_project' });
    }
  });

  it('with no core project open the forks never run (the legacy pin): the legacy body reaches the legacy engine', async () => {
    mockCore.project = null;
    const r = await invoke('track:setVolume', { trackId: 'trk-1', volume: 0.5 });
    // the legacy body: its tool, then the legacy engine's debounced save (the mock throws), never the fork's reply
    expect(r).toMatchObject({ success: false, error: 'the legacy engine was called on a core project' });
    expect(mockLegacyEngine).toHaveBeenCalled();
    mockLegacyEngine.mockClear();
  });
});

describe('J17 forks: the deck output', () => {
  it("loop-a's output is the one pair (audio_set_output_device); Deck B is refused with DECK_B_RETIRED", async () => {
    expect(await coreIpcDeckOutput('loop-a', 'out-2', { provenance: 'user' })).toMatchObject({ success: true });
    expect(mockExecutes).toEqual([{ name: 'audio_set_output_device', params: { deviceId: 'out-2' }, provenance: 'user' }]);
    expect(await coreIpcDeckOutput('loop-b', 'out-2', { provenance: 'user' })).toMatchObject({ success: false, errorCode: DECK_B_RETIRED_CODE });
    expect(mockExecutes).toHaveLength(1);
  });
});

describe('a refused button says it in words', () => {
  it('what is not there, and what to do instead', () => {
    const r = coreIpcRefusal('ableton:exportScene');
    expect(r).toMatchObject({ errorCode: 'unsupported_in_core_project' });
    expect(r?.message).toBe('Exporting to Ableton Live is not available yet. Export the scene as audio, or its tracks as audio or MIDI, instead.');
  });

  it('never its own name, a code or an engine', () => {
    const refused = Object.keys(CHANNEL_TOOL_MAP).filter((channel) => shouldGateIpcChannel(channel) && !CORE_AWARE_IPC_CHANNELS.has(channel));
    expect(refused.length).toBeGreaterThan(10);
    for (const channel of refused) {
      const words = coreIpcRefusal(channel)?.message ?? '';
      expect({ channel, words }).toEqual({ channel, words: expect.stringMatching(/^[A-Z].*[.]$/) });
      expect(words).not.toMatch(/new engine|core project|\w:\w|\w_\w/);
    }
  });

  it("S-871 P12: the recording channels say the preview's words; the routing setup says its own, without codes", () => {
    expect(coreIpcRefusal('audioDevice:autoSetInputGain')?.message).toBe(RECORDING_PREVIEW_MESSAGE);
    expect(coreIpcRefusal('audioRouting:applyConfig')?.message).toMatch(/^Changing the output setup here is not available in this preview yet/);
  });
});
