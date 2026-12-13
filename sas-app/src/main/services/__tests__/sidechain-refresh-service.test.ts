/**
 * Sidechain refresh service tests — event filtering, debounce coalescing,
 * per-bus error isolation, and the blob "configured" predicate.
 *
 * The service's collaborators are injected (invoke + listConfiguredBuses),
 * so these tests drive it purely through the real DomainEventBus singleton.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

import {
  initSidechainRefresh,
  blobHasSidechain,
  SIDECHAIN_REFRESH_EVENT_TYPES,
} from '../sidechain-refresh-service';
import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent } from '../../../shared/types/domain-events';

describe('sidechain-refresh-service', () => {
  let cleanup: (() => void) | null = null;
  let invoke: jest.Mock<(pluginId: string, method: string, args: unknown[], activeSceneId: string | null | undefined) => Promise<unknown>>;
  let buses: Array<{ pluginId: string; sceneId: string }>;

  beforeEach(() => {
    jest.useFakeTimers();
    invoke = jest.fn<(pluginId: string, method: string, args: unknown[], activeSceneId: string | null | undefined) => Promise<unknown>>()
      .mockResolvedValue(undefined);
    buses = [{ pluginId: '@signalsandsorcery/bass-generator', sceneId: 'scene-1' }];
    cleanup = initSidechainRefresh({
      invoke,
      listConfiguredBuses: () => buses,
      debounceMs: 100,
    });
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    jest.useRealTimers();
  });

  async function flushDebounce(ms = 150): Promise<void> {
    jest.advanceTimersByTime(ms);
    // Drain the async refresh chain (invoke promises).
    await Promise.resolve();
    await Promise.resolve();
  }

  it('refreshes every configured bus after a kick-affecting event (debounced)', async () => {
    DomainEventBus.getInstance().emit(
      makeDomainEvent('track:midi-written', { trackId: 't1', noteCount: 4 })
    );
    expect(invoke).not.toHaveBeenCalled(); // debounce pending

    await flushDebounce();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      '@signalsandsorcery/bass-generator',
      'refreshPanelBusSidechain',
      ['scene-1'],
      undefined // MUST NOT repoint the host's active scene
    );
  });

  it('coalesces bursts of events into one refresh pass', async () => {
    const bus = DomainEventBus.getInstance();
    bus.emit(makeDomainEvent('track:midi-written', { trackId: 't1', noteCount: 4 }));
    jest.advanceTimersByTime(50);
    bus.emit(makeDomainEvent('track:created', { sceneId: 's', trackId: 't2', displayName: 'K', kind: 'synth' }));
    jest.advanceTimersByTime(50);
    bus.emit(makeDomainEvent('scene:bars-changed', { sceneId: 's', bars: 8 }));

    await flushDebounce();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('ignores events that cannot move kick onsets', async () => {
    DomainEventBus.getInstance().emit(
      makeDomainEvent('track:volume-changed', { trackId: 't1', volume: -6 })
    );
    await flushDebounce();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('a failing bus does not block the others', async () => {
    buses = [
      { pluginId: '@signalsandsorcery/bass-generator', sceneId: 'scene-1' },
      { pluginId: '@signalsandsorcery/pad-generator', sceneId: 'scene-2' },
    ];
    invoke.mockRejectedValueOnce(new Error('engine offline'));

    DomainEventBus.getInstance().emit(
      makeDomainEvent('track:role-changed', { trackId: 'eng-1', role: 'kicks', layerFamily: 'neutral' })
    );
    await flushDebounce();

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1][0]).toBe('@signalsandsorcery/pad-generator');
  });

  it('stops refreshing after cleanup', async () => {
    cleanup?.();
    cleanup = null;

    DomainEventBus.getInstance().emit(
      makeDomainEvent('track:midi-written', { trackId: 't1', noteCount: 4 })
    );
    await flushDebounce();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('covers every event type that can move kick onsets, the loop span, or animate inputs', () => {
    expect([...SIDECHAIN_REFRESH_EVENT_TYPES].sort()).toEqual(
      [
        // bpm:changed exists for the ANIMATE rows (fade curves are
        // seconds-domain); the bus DSP ignores it — idempotent re-push.
        'bpm:changed',
        'scene:bars-changed',
        'scene:time-signature-changed',
        'track:created',
        'track:deleted',
        'track:midi-generated',
        'track:midi-written',
        'track:role-changed',
        'track:scene-changed',
      ].sort()
    );
  });
});

describe('blobHasSidechain', () => {
  it('true only for an engaged blob carrying a sidechain object', () => {
    expect(
      blobHasSidechain(
        JSON.stringify({ version: 1, engaged: true, sidechain: { amount: 0.5, presetId: 'classic' } })
      )
    ).toBe(true);
    expect(blobHasSidechain(JSON.stringify({ version: 1, engaged: true, fx: [] }))).toBe(false);
    expect(
      blobHasSidechain(JSON.stringify({ engaged: false, sidechain: { amount: 0.5, presetId: 'classic' } }))
    ).toBe(false);
    expect(blobHasSidechain('not-json{{{')).toBe(false);
  });
});
