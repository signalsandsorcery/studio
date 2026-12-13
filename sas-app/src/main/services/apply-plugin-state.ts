/**
 * Restore a track's persisted `preset_state` onto a freshly-loaded plugin
 * instance — the single source of truth for "apply a saved patch".
 *
 * `tracks.preset_state` is a JSON wrapper:
 *   { pluginState, stateType?, synth?, version, updated_at }
 *
 *   - stateType 'raw' → the plugin's OWN VST3/AU `getStateInformation()` blob.
 *     This is how third-party synths (u-he Diva, Xfer Serum) persist their
 *     patches. It MUST be restored via `setRawPluginState`; the legacy engine's
 *     ValueTree `setState` silently drops the patch for these plugins, so
 *     applying a raw blob through the ValueTree path corrupts the sound.
 *   - stateType 'valuetree' / absent → the legacy engine ValueTree XML (Surge XT
 *     presets). Restore via `setPluginState`.
 *
 * Before this helper, five restore sites each re-implemented the parse + apply
 * inline, and every one of them used `setPluginState` unconditionally — so a
 * Diva/Serum patch round-tripped through the wrong engine API on project open
 * and on `.sasproj` import. Centralising here keeps the raw-vs-ValueTree
 * decision in one place.
 */
import type { BridgeResult } from '../../audio-engine/bridge-interface';

export interface PersistedPresetState {
  pluginState?: string;
  stateType?: 'raw' | 'valuetree' | string;
}

/** Minimal structural view of the engine — just the two state setters. */
export interface PluginStateEngine {
  setPluginState(
    trackId: string,
    pluginIndex: number,
    state: string
  ): Promise<BridgeResult<unknown>>;
  setRawPluginState(
    trackId: string,
    pluginIndex: number,
    state: string
  ): Promise<BridgeResult<unknown>>;
}

export interface ApplyPresetStateResult {
  /** true when a state blob was actually sent to the engine */
  applied: boolean;
  /** true when nothing needed applying, or the engine accepted the blob */
  ok: boolean;
  /** true when the raw VST3/AU path (`setRawPluginState`) was used */
  raw: boolean;
  error?: string;
}

/**
 * Normalise a persisted preset value into a {@link PersistedPresetState}.
 * Accepts either the raw `preset_state` column string or an already-parsed
 * object (engine-load's open path hands us the object from
 * `getTrackPresetState`). Legacy rows that stored the bare base64 state with
 * no JSON wrapper are treated as `{ pluginState: <the-string> }`.
 */
export function parsePresetState(
  presetState: string | PersistedPresetState | null | undefined
): PersistedPresetState | null {
  if (!presetState) return null;
  if (typeof presetState !== 'string') return presetState;
  try {
    return JSON.parse(presetState) as PersistedPresetState;
  } catch {
    // Not JSON — a legacy bare-base64 state. Use it as-is.
    return { pluginState: presetState };
  }
}

/**
 * Apply a track's persisted patch to a plugin at `pluginIndex`, choosing the
 * correct engine API from `stateType`.
 */
export async function applyPersistedPluginState(
  engine: PluginStateEngine,
  engineTrackId: string,
  pluginIndex: number,
  presetState: string | PersistedPresetState | null | undefined
): Promise<ApplyPresetStateResult> {
  const parsed = parsePresetState(presetState);
  if (!parsed || !parsed.pluginState) {
    return { applied: false, ok: true, raw: false };
  }

  // These engine setters are called directly, bypassing PluginHostImpl, so the
  // cached parameter table (and its latched relative-write origin) must be
  // dropped here too — otherwise a restored project keeps the origin of
  // whatever sound the track held before the patch was applied.
  const { invalidateParamCache } = await import('./plugin-host-mixins/instrument');
  invalidateParamCache(engineTrackId);

  const raw = parsed.stateType === 'raw';
  const result = raw
    ? await engine.setRawPluginState(engineTrackId, pluginIndex, parsed.pluginState)
    : await engine.setPluginState(engineTrackId, pluginIndex, parsed.pluginState);

  return {
    applied: true,
    ok: result.ok,
    raw,
    error: result.ok ? undefined : result.error,
  };
}
