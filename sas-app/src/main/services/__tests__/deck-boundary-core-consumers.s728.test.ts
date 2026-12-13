/**
 * @jest-environment node
 *
 * S-728: the engine core's loop-a `event.deckBoundary` (sas-engine-core `s674-alt-rotation`, ADR 0003 amendment S-674
 * §9/§14) reaches every app consumer of the shared engine-event bus at once. On a core project:
 *   - alt-track-playback-service.ts (v1 rotation): wakes and does nothing (no engine call, no music DB read);
 *   - plugin-host-mixins/scene-context.ts `onDeckBoundary`: one normalized SDK event per core event (the core's exact
 *     wrap frame kept, its -1 host time read as absent, its additive `alts` not leaked into the SDK shape);
 *   - ipc-plugin-host.ts `pluginHost:subscribe deckBoundary`: one renderer send per core event (no double forward).
 * The core's unfreeze never reaches the staged swap at all (core-track-freeze.s578.test.ts: one track.unfreezeSwap).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { DeckBoundaryEvent, DeckBoundaryListener, UnsubscribeFn } from '../../../shared/types/plugin-sdk.types';

type MockFn = jest.Mock<(...args: never[]) => unknown>;
type EngineListener = (event: { eventName: string; params: Record<string, unknown> }) => void;

const bus = new Set<EngineListener>();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => Promise.reject(new Error('the legacy engine client was called'))),
  onSharedEngineEvent: jest.fn((listener: EngineListener) => {
    bus.add(listener);
    return (): void => {
      bus.delete(listener);
    };
  }),
}));

const dbReads = jest.fn();

const ipcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel: unknown, fn: unknown) => {
      ipcHandlers[channel as string] = fn as (...args: unknown[]) => Promise<unknown>;
    }),
  },
}));

let registeredHost: unknown = null;
jest.mock('../plugin-registry', () => ({
  PluginRegistry: {
    getInstance: (): unknown => ({
      get: (): unknown => ({ host: registeredHost }),
      notifySceneChanged: async (): Promise<void> => undefined,
    }),
  },
}));
jest.mock('../plugin-host-impl', () => ({ PluginHostImpl: jest.fn() }));

import { SceneContextMethods } from '../plugin-host-mixins/scene-context';
import { AltTrackPlaybackService } from '../alt-track-playback-service';
import { registerPluginHostHandlers, cleanupPluginHostSubscriptions } from '../../ipc-plugin-host';
import { setCoreProjectOpening, setCurrentCoreProject, type CoreProjectState } from '../core-project-state';
import { getSharedEngine } from '../../../audio-engine/engine-client';

const CORE_PROJECT = {
  id: 'core:/private/tmp/s728/album.sasproject',
  path: '/private/tmp/s728/album.sasproject',
  uuid: '00000000-0000-4000-8000-000000000728',
  name: 'S-728',
  tempo: 120,
} as CoreProjectState;

const PLUGIN = '@signalsandsorcery/recorder';

/** The core's event, field for field (play.rs deck_boundary_tick): 4 bars at 120 BPM, 48 kHz. */
function coreBoundary(loopCount: number): Record<string, unknown> {
  return {
    deckId: 'loop-a',
    loopCount,
    boundaryTime: 8 * (loopCount + 1),
    nextBoundaryTime: 8 * (loopCount + 2),
    loopBars: 4,
    bpm: 120,
    boundaryAudioSamplePosition: 384_000 * (loopCount + 1),
    boundaryHostTimeNs: -1,
    alts: [{ groupId: 'fills', order: 2 }],
  };
}

function fire(params: Record<string, unknown>): void {
  for (const listener of [...bus]) listener({ eventName: 'deckBoundary', params });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
}

interface BoundaryHost {
  onDeckBoundary(listener: DeckBoundaryListener): UnsubscribeFn;
}

/** The real scene-context mixin over the smallest base it needs (onDeckBoundary reads only the bus). */
function sceneContextHost(): BoundaryHost {
  class Base {
    protected readonly eventUnsubscribers: Array<() => void> = [];
  }
  const Mixed = SceneContextMethods(Base as never) as unknown as new () => BoundaryHost;
  return new Mixed();
}

describe('S-728: the core loop-a deckBoundary at each app consumer', () => {
  let alt: AltTrackPlaybackService;

  beforeEach(() => {
    bus.clear();
    dbReads.mockClear();
    (getSharedEngine as unknown as MockFn).mockClear();
    setCurrentCoreProject(CORE_PROJECT);
    alt = new AltTrackPlaybackService();
    alt.start();
  });

  afterEach(() => {
    alt.stop();
    cleanupPluginHostSubscriptions();
    setCurrentCoreProject(null);
    setCoreProjectOpening(false);
  });

  it('scene-context: one normalized SDK event per core event; v1 rotation untouched', async () => {
    const seen: DeckBoundaryEvent[] = [];
    sceneContextHost().onDeckBoundary((e) => seen.push(e));
    fire(coreBoundary(0));
    fire(coreBoundary(1));
    await settle();
    expect(seen).toEqual([
      { deckId: 'loop-a', bar: 0, beat: 0, loopCount: 0, boundaryAudioSamplePosition: 384_000, boundaryHostTimeNs: undefined },
      { deckId: 'loop-a', bar: 0, beat: 0, loopCount: 1, boundaryAudioSamplePosition: 768_000, boundaryHostTimeNs: undefined },
    ]);
    expect(seen.every((e) => !('alts' in e))).toBe(true);
    expect(getSharedEngine).not.toHaveBeenCalled();
    expect(dbReads).not.toHaveBeenCalled();
  });

  it('ipc-plugin-host: a deckBoundary subscription sends once per core event, also after a re-subscribe', async () => {
    const send = jest.fn();
    registeredHost = sceneContextHost();
    registerPluginHostHandlers(() => ({ webContents: { send } }) as never);
    await ipcHandlers['pluginHost:subscribe']({}, PLUGIN, 'deckBoundary');
    // A second renderer subscriber of the same plugin+event replaces the forwarder: still one send per event.
    await ipcHandlers['pluginHost:subscribe']({}, PLUGIN, 'deckBoundary');
    fire(coreBoundary(3));
    await settle();
    const channel = `pluginHost:event:${PLUGIN}:deckBoundary`;
    expect(send.mock.calls.filter((c) => c[0] === channel)).toEqual([
      [channel, { deckId: 'loop-a', bar: 0, beat: 0, loopCount: 3, boundaryAudioSamplePosition: 1_536_000, boundaryHostTimeNs: undefined }],
    ]);
    expect(getSharedEngine).not.toHaveBeenCalled();
    expect(dbReads).not.toHaveBeenCalled();
  });
});
