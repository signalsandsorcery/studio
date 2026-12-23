import { PluginError, type TrackFreezeState } from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { DomainEventBus } from '../domain-event-bus';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { runUserIntent, userEventOptions } from '../user-intent';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Track-freeze methods (ownership-scoped) for PluginHostImpl — the
 * PluginHost face of track-freeze-service.ts, powering the drawer's Freeze
 * tab (deep-freeze-and-export.md §9). All mechanics (fader-neutral render,
 * stem substitution, chain restore, retention, project save) live in the
 * service so the track_freeze / track_unfreeze agent tools share the exact
 * same behavior; this mixin adds ownership assertion and PluginError
 * wrapping. The service's typed error codes ride in the message so the
 * panel can show the remedy (e.g. missing plugins block unfreeze).
 */
export function FreezeMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  /** @since SDK 2.46.0 — feature-detected by the drawer (`typeof host.getTrackFreezeState === 'function'`). */
  async getTrackFreezeState(trackId: string): Promise<TrackFreezeState> {
    this.assertOwned(trackId);
    const { getTrackFreezeStateByEngineId } = await import('../track-freeze-service');
    try {
      return await getTrackFreezeStateByEngineId(trackId);
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * @since SDK 2.46.0 — renders take seconds; the promise resolves when the
   * track is frozen.
   *
   * `options.force` (@since SDK 2.67.0) re-renders the stem even when the
   * freeze hash is unchanged — the escape hatch for sound changes the app
   * cannot see (a third-party instrument's patch edited in its own editor).
   */
  async freezeTrack(
    trackId: string,
    options?: { force?: boolean }
  ): Promise<TrackFreezeState> {
    this.assertOwned(trackId);
    const { freezeTrackByEngineId } = await import('../track-freeze-service');
    try {
      const { state, rendered, warnings } = await freezeTrackByEngineId(trackId, {
        force: options?.force === true,
      });
      // Document-dirty + agent observers see drawer freezes like tool freezes.
      void runUserIntent('track:frozen', { trackId, rendered }, () => {
        DomainEventBus.getInstance().emit(
          makeDomainEvent('track:frozen', { trackId, rendered }, userEventOptions())
        );
      });
      // The state has no place for what the render named: the musician is told in a toast.
      if (warnings && warnings.length > 0) {
        const [{ toast }, { warningWords }] = await Promise.all([import('../../toast-helper'), import('../core-scene-export')]);
        toast.warning('Track frozen', warningWords(warnings), 12_000);
      }
      return state;
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
  }

  /** @since SDK 2.46.0 — refuses (with the plugin names in the message) while deps are provably missing. */
  async unfreezeTrack(trackId: string): Promise<TrackFreezeState> {
    this.assertOwned(trackId);
    const { unfreezeTrackByEngineId } = await import('../track-freeze-service');
    try {
      const state = await unfreezeTrackByEngineId(trackId);
      void runUserIntent('track:unfrozen', { trackId }, () => {
        DomainEventBus.getInstance().emit(
          makeDomainEvent('track:unfrozen', { trackId }, userEventOptions())
        );
      });
      return state;
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
  }
  };
}
