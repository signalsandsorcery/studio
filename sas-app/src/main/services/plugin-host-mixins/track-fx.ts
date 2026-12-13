import {
  PluginError,
  type ManagedFxIntent,
  type TrackExternalFxEntry,
  type TrackFxCopyResult,
} from '../../../shared/types/plugin-sdk.types';
import { scheduleProjectSave } from '../debounced-project-save';
import type { PluginHostImplCore } from '../plugin-host-impl';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Track external-FX methods (ownership-scoped) for PluginHostImpl — the
 * PluginHost face of track-external-fx-service.ts: third-party VST3/AU FX
 * inserts on ONE track — since SDK 3.0.0 the only user-facing per-track FX
 * surface (plus the closed managed-intent preset below).
 * All heavy lifting (chain classification,
 * blob persistence, raw-state replay) lives in the service so the dsl_fx_*
 * agent tools share the exact same behavior; this mixin adds ownership
 * assertion, PluginError wrapping and the debounced project save.
 */
export function TrackFxMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  /**
   * Host-managed FX by closed INTENT (@since SDK 3.0.0) — the one surviving
   * use of engine built-in FX after their removal from the product.
   * 'safety-limiter' arms the brickwall compressor preset, resolved BY NAME
   * so no cross-repo preset-index contract exists. Deliberately ephemeral:
   * never persisted to fx_preset_data (built-ins are stripped from projects
   * on every load; owners re-arm after adoption).
   */
  async applyManagedFxPreset(trackId: string, intent: ManagedFxIntent): Promise<void> {
    this.assertOwned(trackId);
    if (intent !== 'safety-limiter') {
      throw new PluginError('VALIDATION_ERROR', `Unknown managed FX intent: ${String(intent)}`);
    }
    const { FX_PRESET_CONFIGS } = await import('../../../shared/constants/fx-presets');
    const limiterIndex = FX_PRESET_CONFIGS.compressor.presets.findIndex(
      (p): boolean => p.name === 'Limiter / Safety',
    );
    if (limiterIndex < 0) {
      throw new PluginError('ENGINE_ERROR', 'Limiter / Safety preset not found');
    }
    const { toggleFx } = await import('../fx-toggle-service');
    const result = await toggleFx(trackId, 'compressor', true, limiterIndex, 1.0);
    if (!result.success) {
      throw new PluginError('ENGINE_ERROR', result.error ?? 'Failed to arm safety limiter');
    }
  }

  async getTrackExternalFx(trackId: string): Promise<TrackExternalFxEntry[]> {
    this.assertOwned(trackId);
    const { ensureTrackExternalFx } = await import('../track-external-fx-service');
    try {
      return await ensureTrackExternalFx(trackId);
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
  }

  async loadTrackExternalFx(trackId: string, pluginId: string): Promise<TrackExternalFxEntry> {
    this.assertOwned(trackId);
    const { loadTrackExternalFx } = await import('../track-external-fx-service');
    let entry: TrackExternalFxEntry;
    try {
      entry = await loadTrackExternalFx(trackId, pluginId);
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
    // Debounced auto-save — the .sas edit file owns chain structure; make
    // sure it catches up with the mutation (chain structure lives in the edit).
    const engine = await this.getEngine();
    scheduleProjectSave(engine);
    return entry;
  }

  async removeTrackExternalFx(trackId: string, fxIndex: number): Promise<void> {
    this.assertOwned(trackId);
    const { removeTrackExternalFx } = await import('../track-external-fx-service');
    try {
      await removeTrackExternalFx(trackId, fxIndex);
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
    const engine = await this.getEngine();
    scheduleProjectSave(engine);
  }

  async setTrackExternalFxEnabled(trackId: string, fxIndex: number, enabled: boolean): Promise<void> {
    this.assertOwned(trackId);
    const { setTrackExternalFxEnabled } = await import('../track-external-fx-service');
    try {
      await setTrackExternalFxEnabled(trackId, fxIndex, enabled);
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
    const engine = await this.getEngine();
    scheduleProjectSave(engine);
  }

  /** Move an external FX to another slot (drag-to-reorder; splice semantics —
   *  the FX lands AT `toFxIndex`). @since SDK 2.51.0 */
  async moveTrackExternalFx(trackId: string, fromFxIndex: number, toFxIndex: number): Promise<void> {
    this.assertOwned(trackId);
    const { moveTrackExternalFx } = await import('../track-external-fx-service');
    try {
      await moveTrackExternalFx(trackId, fromFxIndex, toFxIndex);
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
    const engine = await this.getEngine();
    scheduleProjectSave(engine);
  }

  async showTrackExternalFxEditor(trackId: string, fxIndex: number): Promise<void> {
    this.assertOwned(trackId);
    const { showTrackExternalFxEditor } = await import('../track-external-fx-service');
    try {
      await showTrackExternalFxEditor(trackId, fxIndex);
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * Copy a SOURCE track's FX chain (external inserts; `builtIn` is always
   * empty since the built-in FX retirement)
   * onto an owned track. Source addressed by DB row id, cross-scene and
   * ownership-free (the `getTrackSound` pattern — transition layers copy from
   * the from/to scenes); only the DEST is ownership-asserted. @since SDK 2.41.0
   */
  async copyTrackFxFrom(destTrackId: string, sourceTrackDbId: string): Promise<TrackFxCopyResult> {
    this.assertOwned(destTrackId);
    const projectId = this.projectId;
    if (!projectId) throw new PluginError('ENGINE_ERROR', 'No project bound');
    const { copyTrackFxFromSource } = await import('../track-fx-copy');
    let result: TrackFxCopyResult;
    try {
      result = await copyTrackFxFromSource({
        projectId,
        sourceTrackDbId,
        destEngineTrackId: destTrackId,
      });
    } catch (e) {
      throw new PluginError('ENGINE_ERROR', e instanceof Error ? e.message : String(e));
    }
    // The .sas edit file owns chain structure — catch up with the mutation.
    const engine = await this.getEngine();
    scheduleProjectSave(engine);
    return result;
  }
  };
}
