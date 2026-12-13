/**
 * Bus-DSP refresh service — motion coverage (sidechain coverage lives in
 * sidechain-refresh-service.test.ts; this file pins the motion additions).
 *
 * Cases:
 *   - blobHasMotion recognizes engaged blobs with a motion field only,
 *   - a scene-shape event refreshes motion-configured buses via
 *     refreshPanelBusMotion (and sidechain via refreshPanelBusSidechain when
 *     both are configured),
 *   - rows without flags stay sidechain-only (back-compat contract),
 *   - activeSceneId stays undefined so background scenes are never repointed.
 */

import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { initSidechainRefresh, blobHasMotion, blobHasSidechain } from '../sidechain-refresh-service';
import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent } from '../../../shared/types/domain-events';

type InvokeCall = [string, string, unknown[], string | null | undefined];

function emitBarsChanged(): void {
  DomainEventBus.getInstance().emit(makeDomainEvent('scene:bars-changed', { sceneId: 'scene-1', bars: 8 }));
}

const flush = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('bus-DSP refresh — motion', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it('blobHasMotion: engaged + motion object only', () => {
    expect(blobHasMotion(JSON.stringify({ engaged: true, motion: { amount: 0.5 } }))).toBe(true);
    expect(blobHasMotion(JSON.stringify({ engaged: true, sidechain: { amount: 0.5 } }))).toBe(false);
    expect(blobHasMotion(JSON.stringify({ engaged: false, motion: { amount: 0.5 } }))).toBe(false);
    expect(blobHasMotion('not json')).toBe(false);
    // And the sidechain twin ignores motion-only blobs.
    expect(blobHasSidechain(JSON.stringify({ engaged: true, motion: { amount: 0.5 } }))).toBe(false);
  });

  it('refreshes motion (and sidechain when both configured) after a scene-shape event', async () => {
    const invoke = jest.fn<(...args: InvokeCall) => Promise<unknown>>().mockResolvedValue(undefined);
    cleanup = initSidechainRefresh({
      invoke: invoke as never,
      listConfiguredBuses: () => [
        { pluginId: '@sas/bass', sceneId: 'scene-1', sidechain: true, motion: true },
        { pluginId: '@sas/synth', sceneId: 'scene-2', sidechain: false, motion: true },
      ],
      debounceMs: 10,
    });

    emitBarsChanged();
    await flush(50);

    const calls = invoke.mock.calls as unknown as InvokeCall[];
    expect(calls).toContainEqual(['@sas/bass', 'refreshPanelBusSidechain', ['scene-1'], undefined]);
    expect(calls).toContainEqual(['@sas/bass', 'refreshPanelBusMotion', ['scene-1'], undefined]);
    expect(calls).toContainEqual(['@sas/synth', 'refreshPanelBusMotion', ['scene-2'], undefined]);
    // sidechain:false row never gets a sidechain refresh
    expect(calls).not.toContainEqual(['@sas/synth', 'refreshPanelBusSidechain', ['scene-2'], undefined]);
    // every call is scene-explicit with NO active-scene repoint
    for (const call of calls) {
      expect(call[3]).toBeUndefined();
    }
  });

  it('rows without flags stay sidechain-only (back-compat)', async () => {
    const invoke = jest.fn<(...args: InvokeCall) => Promise<unknown>>().mockResolvedValue(undefined);
    cleanup = initSidechainRefresh({
      invoke: invoke as never,
      listConfiguredBuses: () => [{ pluginId: '@sas/bass', sceneId: 'scene-1' }],
      debounceMs: 10,
    });

    emitBarsChanged();
    await flush(50);

    const methods = (invoke.mock.calls as unknown as InvokeCall[]).map((c) => c[1]);
    expect(methods).toEqual(['refreshPanelBusSidechain']);
  });
});
