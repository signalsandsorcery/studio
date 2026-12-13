/**
 * Bus-DSP refresh service — ANIMATE coverage (sidechain/motion coverage lives
 * in sidechain-refresh-service.test.ts / bus-motion-refresh.test.ts; this
 * file pins the animate additions).
 *
 * Cases:
 *   - blobHasAnimations recognizes non-empty animate blobs,
 *   - an animate row refreshes via refreshAnimations ONLY (never the bus
 *     methods — the back-compat "no flags = sidechain-only" default must not
 *     misfire on animate rows),
 *   - bpm:changed triggers a refresh (seconds-domain fade curves re-sync),
 *   - activeSceneId stays undefined (background scenes never repointed).
 */

import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { initSidechainRefresh, blobHasAnimations } from '../sidechain-refresh-service';
import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent } from '../../../shared/types/domain-events';

type InvokeCall = [string, string, unknown[], string | null | undefined];

const flush = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('bus-DSP refresh — animate', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it('blobHasAnimations: non-empty animations array only', () => {
    expect(blobHasAnimations(JSON.stringify({ version: 1, animations: [{ id: 'a' }] }))).toBe(true);
    expect(blobHasAnimations(JSON.stringify({ version: 1, animations: [] }))).toBe(false);
    expect(blobHasAnimations(JSON.stringify({ engaged: true }))).toBe(false);
    expect(blobHasAnimations('not json')).toBe(false);
  });

  it('an animate row refreshes via refreshAnimations only, with undefined activeSceneId', async () => {
    const invoke = jest.fn<(...args: InvokeCall) => Promise<unknown>>().mockResolvedValue(undefined);
    cleanup = initSidechainRefresh({
      invoke: invoke as never,
      listConfiguredBuses: () => [
        { pluginId: '@signalsandsorcery/animate', sceneId: 'scene-1', animate: true },
        { pluginId: '@sas/bass', sceneId: 'scene-1', sidechain: true },
      ],
      debounceMs: 10,
    });

    DomainEventBus.getInstance().emit(
      makeDomainEvent('scene:bars-changed', { sceneId: 'scene-1', bars: 8 })
    );
    await flush(50);

    const calls = invoke.mock.calls as unknown as InvokeCall[];
    expect(calls).toContainEqual([
      '@signalsandsorcery/animate',
      'refreshAnimations',
      ['scene-1'],
      undefined,
    ]);
    // The animate row must NOT fall into the sidechain back-compat default.
    expect(
      calls.filter(
        (c) => c[0] === '@signalsandsorcery/animate' && c[1] !== 'refreshAnimations'
      )
    ).toHaveLength(0);
    // The plain bus row still refreshes.
    expect(calls).toContainEqual(['@sas/bass', 'refreshPanelBusSidechain', ['scene-1'], undefined]);
  });

  it('bpm:changed triggers an animate refresh (fade curves are seconds-domain)', async () => {
    const invoke = jest.fn<(...args: InvokeCall) => Promise<unknown>>().mockResolvedValue(undefined);
    cleanup = initSidechainRefresh({
      invoke: invoke as never,
      listConfiguredBuses: () => [
        { pluginId: '@signalsandsorcery/animate', sceneId: 'scene-1', animate: true },
      ],
      debounceMs: 10,
    });

    DomainEventBus.getInstance().emit(makeDomainEvent('bpm:changed', { bpm: 140 }));
    await flush(50);

    const calls = invoke.mock.calls as unknown as InvokeCall[];
    expect(calls).toContainEqual([
      '@signalsandsorcery/animate',
      'refreshAnimations',
      ['scene-1'],
      undefined,
    ]);
  });
});
