/**
 * @jest-environment node
 *
 * One drag of a slider is one Undo, whichever slider it is. A panel's track faders already joined their ticks into one
 * step; these did not, so one drag left several steps and Undo went back through the middle of it:
 *   - a panel bus's volume, Duck amount and Motion amount (`pluginHost:invoke`);
 *   - the track volume and pan channels (`track:setVolume`, `track:setPan`), which "Other tracks" uses.
 * The real handlers and the real coalescer over the recorded fake core; the fake keeps the core's own Undo steps.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const ipcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

jest.mock('electron', () => ({
  ipcMain: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle: jest.fn().mockImplementation((...ipcArgs: any[]) => {
      ipcHandlers[ipcArgs[0] as string] = ipcArgs[1] as (...args: unknown[]) => Promise<unknown>;
    }),
  },
}));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(() => null),
    resolveBoundProject: jest.fn(() => null),
  },
}));
const mockHost: Record<string, unknown> = {
  _setActiveSceneId: jest.fn() as MockFn,
  _setProjectId: jest.fn() as MockFn,
  _assertSceneMeterSupported: jest.fn() as MockFn,
  getActiveSceneId: jest.fn() as MockFn,
};
jest.mock('../services/plugin-registry', () => ({
  PluginRegistry: { getInstance: (): unknown => ({ get: (): unknown => ({ host: mockHost }), notifySceneChanged: async (): Promise<void> => undefined }) },
}));
jest.mock('../services/plugin-host-impl', () => ({ PluginHostImpl: jest.fn() }));
jest.mock('../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import { registerPluginHostHandlers, cleanupPluginHostSubscriptions } from '../ipc-plugin-host';
import { registerTrackHandlers } from '../ipc-handlers/track';
import { ToolRegistry } from '../services/tool-registry';
import { IntentLog } from '../services/intent-log';
import { _setCoreHostingEngineForTests } from '../services/core-plugin-hosting';
import { _resetFaderCoalescerForTests, FADER_GESTURE_IDLE_MS } from '../services/core-fader-coalescer';
import { installFakeCore, uninstallFakeCore } from '../services/__tests__/fixtures/core-s4-fake-core';
import { FakeHostingCore } from '../services/__tests__/fixtures/core-hosting-fake';
import { newPageUndoStep } from '../../shared/utils/page-undo-step';
import { IDS } from '../services/__tests__/fixtures/core-s3-transcripts';
import type { ToolDefinition } from '../../shared/types/tool-registry.types';

let fake: FakeHostingCore;
let clock = 0;
/** The step the page named for the press in progress, sent with every value (undefined: no pointer, as the keyboard). */
let press: string | undefined;
const host = async (method: string, ...args: unknown[]): Promise<void> => {
  const r = await ipcHandlers['pluginHost:invoke']!({ sender: { id: 1 } }, 'sas-bass', method, args, IDS.verse, ...(press === undefined ? [] : [press]));
  expect(r).toBeFalsy(); // a void method: an error would come back as an envelope
};
const ipc = async (channel: string, params: Record<string, unknown>): Promise<void> => {
  expect(await ipcHandlers[channel]!({ sender: { id: 1 } }, press === undefined ? params : { ...params, undoStep: press })).toMatchObject({ success: true });
};
/** The ticks of one drag, 200 ms apart (the coalescer's clock and the core's move together). */
async function drag(values: number[], send: (v: number) => Promise<void>): Promise<void> {
  for (const v of values) {
    await send(v);
    clock += 200;
    fake.now += 200;
  }
}
function pause(): void {
  clock += FADER_GESTURE_IDLE_MS + 600;
  fake.now += FADER_GESTURE_IDLE_MS + 600;
}
/** How many Undo steps the core holds. */
async function steps(): Promise<number> {
  const r = await fake.coreIntentHistory({ limit: 1 });
  if (!r.ok) throw new Error('no history');
  return (r.data as { undoDepth: number }).undoDepth;
}

beforeEach(() => {
  for (const m of ['warn', 'log', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  cleanupPluginHostSubscriptions();
  (mockHost.getActiveSceneId as MockFn).mockReturnValue(IDS.verse);
  IntentLog.resetForTests();
  clock = 1_000_000;
  press = undefined;
  _resetFaderCoalescerForTests(() => clock);
  const registry = ToolRegistry.getInstance();
  registry.clear();
  for (const name of ['dsl_track_volume', 'dsl_track_pan']) {
    registry.register({ name, description: name, inputSchema: { type: 'object', properties: { trackId: { type: 'string' }, volume: { type: 'number' }, pan: { type: 'number' } }, required: [] }, handler: async () => ({ success: false, action: name, message: 'the legacy tool ran' }) } as unknown as ToolDefinition);
  }
  registerPluginHostHandlers(() => null);
  registerTrackHandlers();
  fake = new FakeHostingCore();
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
});

afterEach(() => {
  _setCoreHostingEngineForTests(null);
  _resetFaderCoalescerForTests(null);
  uninstallFakeCore();
  ToolRegistry.getInstance().clear();
  jest.restoreAllMocks();
});

const motion = (amount: number): Promise<void> => host('setPanelBusMotion', IDS.verse, { amount });
const duck = (preset: string) => (amount: number): Promise<void> => host('setPanelBusSidechain', IDS.verse, amount, preset, 'eighths', 'preset');
const SLIDERS: Array<[string, number[], (v: number) => Promise<void>]> = [
  ['the bus volume', [-1, -2, -3], (v) => host('setPanelBusVolume', IDS.verse, v)],
  ['the Motion amount', [0.2, 0.4, 0.6], motion],
  ['the Duck amount', [0.2, 0.4, 0.6], duck('classic')],
  ['the track volume channel', [0.2, 0.3, 0.4], (v) => ipc('track:setVolume', { trackId: IDS.bass, volume: v })],
  ['the track pan channel', [0.2, 0.3, 0.4], (v) => ipc('track:setPan', { trackId: IDS.bass, pan: v })],
];

describe('one press of a slider, to its release, is one Undo step', () => {
  it.each(SLIDERS)('%s: a press that rests ten seconds is one step, and the next press straight after it is a second one', async (_name, values, send) => {
    const start = await steps();
    press = newPageUndoStep();
    for (const v of values) {
      await drag([v], send);
      clock += 10_000;
      fake.now += 10_000;
    }
    expect(await steps()).toBe(start + 1);
    press = newPageUndoStep();
    await drag(values.map((v) => v / 2), send);
    expect(await steps()).toBe(start + 2);
  });

  it('two presses straight after each other stay two steps, also while the first is still being sent', async () => {
    const start = await steps();
    const sent: Array<Promise<void>> = [];
    for (const v of [-1, -2]) {
      press = newPageUndoStep();
      sent.push(host('setPanelBusVolume', IDS.verse, v));
    }
    await Promise.all(sent);
    expect(await steps()).toBe(start + 2);
  });

  it('quick changes without a press after one are not part of it', async () => {
    const start = await steps();
    press = newPageUndoStep();
    await drag([-1, -2], (v) => host('setPanelBusVolume', IDS.verse, v));
    press = undefined;
    await drag([-3, -4], (v) => host('setPanelBusVolume', IDS.verse, v));
    expect(await steps()).toBe(start + 2);
  });

  it('a step the page may not name is refused and nothing is written', async () => {
    const start = await steps();
    press = 'plan:run-1';
    await expect(host('setPanelBusVolume', IDS.verse, -1)).rejects.toThrow('nothing was written');
    expect(await ipcHandlers['track:setVolume']!({ sender: { id: 1 } }, { trackId: IDS.bass, volume: 0.2, undoStep: press })).toMatchObject({ success: false });
    expect(await steps()).toBe(start);
  });
});

describe('one drag without a named press is one Undo step', () => {
  it.each(SLIDERS)('%s: a drag is one step, and a second drag after a pause is a second one', async (_name, values, send) => {
    const start = await steps();
    await drag(values, send);
    expect(await steps()).toBe(start + 1);
    pause();
    await drag(values.map((v) => v / 2), send);
    expect(await steps()).toBe(start + 2);
  });

  it('a change of the Duck preset, or of another Motion field, straight after a drag is its own step', async () => {
    const start = await steps();
    await drag([0.2, 0.4], duck('classic'));
    await drag([0.4], duck('hard'));
    expect(await steps()).toBe(start + 2);
    await drag([0.2, 0.4], motion);
    await host('setPanelBusMotion', IDS.verse, { rateQn: 2 });
    expect(await steps()).toBe(start + 4);
  });
});
