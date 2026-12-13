/**
 * FX Toggle Service
 *
 * Manages per-track FX toggle state. The audio engine is the source of truth —
 * FX state is derived from the plugin list on each track.
 *
 * Toggle ON:  loads built-in plugin + applies default preset
 * Toggle OFF: bypasses plugin (setPluginEnabled false) — preserves settings
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import type { EngineClient } from '../../audio-engine/engine-client';
import type { PluginInfo, PluginParameterInfo } from '../../audio-engine/bridge-interface';
import type { FxCategory, TrackFxState, TrackFxDetailState, FxCategoryDetailState } from '../../shared/types/fx-toggle.types';
import {
  FX_CATEGORIES,
  FX_CHAIN_ORDER,
  FX_ENGINE_PLUGIN_NAMES,
  EMPTY_FX_STATE,
  EMPTY_FX_DETAIL_STATE,
  DEFAULT_FX_DRY_WET,
} from '../../shared/types/fx-toggle.types';
import { FX_PRESET_CONFIGS } from '../../shared/constants/fx-presets';

// ============================================================================
// Plugin Name Mapping
// ============================================================================

/**
 * Map from the legacy engine plugin display name to FxCategory.
 * The legacy engine built-in plugins return specific display names from getName().
 */
const ENGINE_NAME_TO_CATEGORY: Record<string, FxCategory> = {
  'Reverb': 'reverb',
  'Delay': 'delay',
  'Equaliser': 'eq',
  '4-Band Equaliser': 'eq',
  '4bandEq': 'eq',
  'Compressor': 'compressor',
  'Chorus': 'chorus',
  'Phaser': 'phaser',
};

/**
 * Try to map an engine plugin name to an FxCategory.
 */
function pluginNameToCategory(name: string): FxCategory | null {
  // Exact match first
  if (name in ENGINE_NAME_TO_CATEGORY) {
    return ENGINE_NAME_TO_CATEGORY[name];
  }
  // Case-insensitive partial match as fallback
  const lower = name.toLowerCase();
  for (const [engineName, category] of Object.entries(ENGINE_NAME_TO_CATEGORY)) {
    if (lower.includes(engineName.toLowerCase())) {
      return category;
    }
  }
  return null;
}

// ============================================================================
// Parameter Name Cache
// ============================================================================

/**
 * Cache of parameter name -> index mappings per plugin type.
 * Key: plugin display name (e.g., "Reverb"), Value: map of paramName -> paramIndex
 */
const parameterIndexCache: Map<string, Map<string, number>> = new Map();

// ============================================================================
// In-Memory Applied FX State
// ============================================================================

/**
 * Tracks what preset and dry/wet we last applied to each track+category.
 * Key: `${engineTrackId}::${category}`, Value: { presetIndex, dryWet }
 *
 * This avoids reverse-engineering preset + dry/wet from engine parameters,
 * which is lossy for gain-scale/ratio-scale interpolation types.
 */
interface AppliedFxState {
  presetIndex: number;
  dryWet: number;
}

const appliedFxStateMap: Map<string, AppliedFxState> = new Map();

function appliedStateKey(engineTrackId: string, category: FxCategory): string {
  return `${engineTrackId}::${category}`;
}

function setAppliedState(engineTrackId: string, category: FxCategory, presetIndex: number, dryWet: number): void {
  appliedFxStateMap.set(appliedStateKey(engineTrackId, category), { presetIndex, dryWet });
}

function getAppliedState(engineTrackId: string, category: FxCategory): AppliedFxState | undefined {
  return appliedFxStateMap.get(appliedStateKey(engineTrackId, category));
}

function clearAppliedState(engineTrackId: string, category: FxCategory): void {
  appliedFxStateMap.delete(appliedStateKey(engineTrackId, category));
}

/**
 * Get or build a parameter name -> index mapping for a plugin.
 */
async function getParameterIndexMap(
  engine: EngineClient,
  trackId: string,
  pluginIndex: number,
  pluginName: string
): Promise<Map<string, number>> {
  // Check cache first
  const cached = parameterIndexCache.get(pluginName);
  if (cached) return cached;

  // Build the mapping
  const listResult = await engine.listPluginParameters(trackId, pluginIndex);
  if (!listResult.ok || !listResult.data) {
    return new Map();
  }

  const indexMap = new Map<string, number>();
  for (const param of listResult.data) {
    indexMap.set(param.name, param.index);
  }

  // Cache it (stable for built-in plugins)
  parameterIndexCache.set(pluginName, indexMap);
  return indexMap;
}

// ============================================================================
// Generic XML State Helper
// ============================================================================

/**
 * Set arbitrary attributes on a plugin's XML state (ValueTree CachedValues).
 *
 * Many legacy-engine built-in plugins (delay, chorus, phaser) store parameters as
 * CachedValues on the ValueTree — NOT as automatable parameters. This helper
 * reads the current state XML, replaces/inserts each attribute, and writes back.
 */
async function setPluginXmlAttributes(
  engine: EngineClient,
  trackId: string,
  pluginIndex: number,
  attributes: Record<string, number | string>
): Promise<void> {
  const stateResult = await engine.getPluginState(trackId, pluginIndex);
  if (!stateResult.ok || !stateResult.data) {
    console.warn(`[FxToggleService] Failed to get plugin state for XML attribute update`);
    return;
  }

  // Decode base64 → XML string
  let xmlString = Buffer.from(stateResult.data, 'base64').toString('utf-8');

  // Replace or insert each attribute
  for (const [attrName, attrValue] of Object.entries(attributes)) {
    // Escape special regex characters in attribute name to prevent regex injection
    const escapedAttrName = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const attrRegex = new RegExp(`\\b${escapedAttrName}="[^"]*"`);
    if (attrRegex.test(xmlString)) {
      xmlString = xmlString.replace(attrRegex, `${attrName}="${attrValue}"`);
    } else {
      // Insert attribute after the opening tag name
      xmlString = xmlString.replace(/<(\w+)/, `<$1 ${attrName}="${attrValue}"`);
    }
  }

  // Re-encode to base64 and set
  const updatedBase64 = Buffer.from(xmlString, 'utf-8').toString('base64');
  await engine.setPluginState(trackId, pluginIndex, updatedBase64);
}

// ============================================================================
// FxToggleService - Core Functions
// ============================================================================

/**
 * Calculate the correct insertion index for a new FX plugin.
 * Maintains signal chain order: EQ -> Comp -> Chorus -> Phaser -> Delay -> Reverb -> Vol&Pan
 */
function calculateInsertIndex(
  category: FxCategory,
  existingPlugins: PluginInfo[]
): number {
  const targetOrder = FX_CHAIN_ORDER[category];

  for (const plugin of existingPlugins) {
    const pluginCategory = pluginNameToCategory(plugin.name);
    if (pluginCategory !== null) {
      const pluginOrder = FX_CHAIN_ORDER[pluginCategory];
      if (pluginOrder > targetOrder) {
        return plugin.index;
      }
    }
  }

  return -1;
}

/**
 * Toggle an FX category on or off for a track.
 *
 * @param engineTrackId - the legacy engine track ID
 * @param category - FX category to toggle
 * @param enabled - true = enable, false = bypass
 * @param presetIndex - Optional preset to apply when enabling (0-4, defaults to random)
 * @param dryWet - Optional dry/wet level (0-1, defaults to the category's defaultDryWet / DEFAULT_FX_DRY_WET)
 * @returns Success status
 */
export async function toggleFx(
  engineTrackId: string,
  category: FxCategory,
  enabled: boolean,
  presetIndex?: number,
  dryWet?: number
): Promise<{ success: boolean; error?: string }> {
  try {
    const engine: EngineClient = await getSharedEngine();

    if (enabled) {
      const effectivePreset = presetIndex ?? Math.floor(Math.random() * 5);
      const effectiveDryWet = dryWet ?? FX_PRESET_CONFIGS[category]?.defaultDryWet ?? DEFAULT_FX_DRY_WET;
      const result = await enableFx(engine, engineTrackId, category, effectivePreset);
      if (result.success) {
        setAppliedState(engineTrackId, category, effectivePreset, effectiveDryWet);
        await setFxDryWet(engineTrackId, category, effectiveDryWet);
      }
      return result;
    } else {
      clearAppliedState(engineTrackId, category);
      return await disableFx(engine, engineTrackId, category);
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[FxToggleService] toggleFx error:`, msg);
    return { success: false, error: msg };
  }
}

/**
 * Enable an FX: check if already loaded, re-enable or load fresh.
 * Applies a preset after loading.
 */
async function enableFx(
  engine: EngineClient,
  trackId: string,
  category: FxCategory,
  presetIndex: number
): Promise<{ success: boolean; error?: string }> {
  const pluginName = FX_ENGINE_PLUGIN_NAMES[category];

  // Get current plugins on the track
  const listResult = await engine.getPluginList(trackId);
  if (!listResult.ok || !listResult.data) {
    return { success: false, error: listResult.error || 'Failed to get plugin list' };
  }

  // Check if plugin is already loaded (just disabled/bypassed)
  const existingPlugin = findPluginByCategory(listResult.data, category);

  if (existingPlugin) {
    // Re-enable the existing plugin
    if (!existingPlugin.enabled) {
      const enableResult = await engine.setPluginEnabled(trackId, existingPlugin.index, true);
      if (!enableResult.ok) {
        return { success: false, error: enableResult.error || 'Failed to enable plugin' };
      }
    }
    // Apply preset to the existing plugin
    await applyPresetParams(engine, trackId, existingPlugin.index, existingPlugin.name, category, presetIndex);
    console.log(`[FxToggleService] Re-enabled ${category} on track ${trackId} at index ${existingPlugin.index}`);
    return { success: true };
  }

  // Plugin not on track — load it at the correct position
  const insertIndex = calculateInsertIndex(category, listResult.data);
  const loadResult = await engine.loadBuiltInPlugin(trackId, pluginName, insertIndex >= 0 ? insertIndex : undefined);

  if (!loadResult.ok) {
    return { success: false, error: loadResult.error || `Failed to load ${category} plugin` };
  }

  // Now find the newly loaded plugin to apply the preset
  const updatedList = await engine.getPluginList(trackId);
  if (updatedList.ok && updatedList.data) {
    const newPlugin = findPluginByCategory(updatedList.data, category);
    if (newPlugin) {
      await applyPresetParams(engine, trackId, newPlugin.index, newPlugin.name, category, presetIndex);
    }
  }

  console.log(`[FxToggleService] Loaded ${category} (${pluginName}) on track ${trackId}`);
  return { success: true };
}

/**
 * Disable an FX: bypass it (don't remove — preserves settings).
 */
async function disableFx(
  engine: EngineClient,
  trackId: string,
  category: FxCategory
): Promise<{ success: boolean; error?: string }> {
  const listResult = await engine.getPluginList(trackId);
  if (!listResult.ok || !listResult.data) {
    return { success: false, error: listResult.error || 'Failed to get plugin list' };
  }

  const existingPlugin = findPluginByCategory(listResult.data, category);

  if (!existingPlugin) {
    return { success: true };
  }

  if (!existingPlugin.enabled) {
    return { success: true };
  }

  const disableResult = await engine.setPluginEnabled(trackId, existingPlugin.index, false);
  if (!disableResult.ok) {
    return { success: false, error: disableResult.error || 'Failed to disable plugin' };
  }

  console.log(`[FxToggleService] Bypassed ${category} on track ${trackId} at index ${existingPlugin.index}`);
  return { success: true };
}

/**
 * Find a plugin in the list that matches an FX category.
 */
function findPluginByCategory(
  plugins: PluginInfo[],
  category: FxCategory
): PluginInfo | undefined {
  return plugins.find((p: PluginInfo): boolean => {
    const cat = pluginNameToCategory(p.name);
    return cat === category;
  });
}

// ============================================================================
// Preset Application
// ============================================================================

/**
 * Apply a preset's parameters to a plugin.
 * For delay presets with noteMultiplier, computes Delay Time from current BPM.
 */
async function applyPresetParams(
  engine: EngineClient,
  trackId: string,
  pluginIndex: number,
  pluginName: string,
  category: FxCategory,
  presetIndex: number
): Promise<void> {
  const config = FX_PRESET_CONFIGS[category];
  if (!config) return;

  const clampedIndex = Math.max(0, Math.min(4, presetIndex));
  const preset = config.presets[clampedIndex];
  if (!preset) return;

  // Get parameter name -> index mapping
  const indexMap = await getParameterIndexMap(engine, trackId, pluginIndex, pluginName);

  // Apply each automatable preset parameter (skip if no automatable params found)
  for (const [paramName, value] of Object.entries(preset.params)) {
    const paramIdx = indexMap.get(paramName);
    if (paramIdx !== undefined) {
      await engine.setPluginParameter(trackId, pluginIndex, paramIdx, value);
    } else {
      console.warn(`[FxToggleService] Parameter "${paramName}" not found on ${category} plugin`);
    }
  }

  // Apply XML state params (for plugins with CachedValue params, e.g. chorus/phaser)
  if (preset.xmlStateParams && Object.keys(preset.xmlStateParams).length > 0) {
    await setPluginXmlAttributes(engine, trackId, pluginIndex, preset.xmlStateParams);
    console.log(`[FxToggleService] Applied XML state params for ${category}`);
  }

  // BPM-synced delay: compute delay length from noteMultiplier and current BPM.
  if (preset.noteMultiplier !== undefined) {
    const bpmResult = await engine.transportGetBPM();
    const bpm = (bpmResult.ok && bpmResult.data) ? bpmResult.data : 120;
    const beatDuration = 60 / bpm;
    const delayTimeSec = beatDuration * preset.noteMultiplier;
    const delayMs = Math.round(delayTimeSec * 1000);
    await setPluginXmlAttributes(engine, trackId, pluginIndex, { length: delayMs });
    console.log(`[FxToggleService] BPM-synced delay: ${bpm} BPM × ${preset.noteMultiplier} = ${delayMs}ms`);
  }

  // Fixed-length delay (non-BPM-synced, e.g. slapback, doubler)
  if (preset.fixedLengthMs !== undefined) {
    await setPluginXmlAttributes(engine, trackId, pluginIndex, { length: preset.fixedLengthMs });
    console.log(`[FxToggleService] Fixed delay: ${preset.fixedLengthMs}ms`);
  }

  console.log(`[FxToggleService] Applied preset "${preset.name}" to ${category} on track ${trackId}`);
}

/**
 * Apply a specific preset to an already-loaded FX plugin.
 *
 * @param engineTrackId - the legacy engine track ID
 * @param category - FX category
 * @param presetIndex - Which preset to apply (0-4)
 */
export async function applyFxPreset(
  engineTrackId: string,
  category: FxCategory,
  presetIndex: number
): Promise<{ success: boolean; error?: string; dryWet?: number }> {
  try {
    const engine: EngineClient = await getSharedEngine();

    const listResult = await engine.getPluginList(engineTrackId);
    if (!listResult.ok || !listResult.data) {
      return { success: false, error: listResult.error || 'Failed to get plugin list' };
    }

    const plugin = findPluginByCategory(listResult.data, category);
    if (!plugin) {
      return { success: false, error: `${category} plugin not loaded on track` };
    }

    const clampedIndex = Math.max(0, Math.min(4, presetIndex));
    await applyPresetParams(engine, engineTrackId, plugin.index, plugin.name, category, clampedIndex);

    // Compute correct dryWet after applying preset
    const config = FX_PRESET_CONFIGS[category];
    // Start from the category's default (full strength for EQ/compressor, whose
    // slider scales processing intensity rather than a wet/dry blend).
    let newDryWet = config?.defaultDryWet ?? 1.0;
    if (config && config.mixInterpolation === 'direct') {
      if (config.mixParamName) {
        // Automatable mix param (reverb 'Wet Level', delay 'Mix proportion'):
        // the stored value IS the 0-1 dry/wet.
        const preset = config.presets[clampedIndex];
        if (preset && preset.params[config.mixParamName] !== undefined) {
          newDryWet = preset.params[config.mixParamName];
        }
      } else if (config.mixXmlAttr === 'depth') {
        // Phaser: 'depth' is a full-scale sweep used as a SCALED proxy, not a
        // 0-1 proportion (mirrors setFxDryWet). Keep the per-category default so
        // selecting a preset lands at 30% wet, not 100%.
        newDryWet = config.defaultDryWet ?? DEFAULT_FX_DRY_WET;
      } else if (config.mixXmlAttr) {
        // Chorus: 'mixProportion' maps directly to a 0-1 dry/wet.
        const preset = config.presets[clampedIndex];
        if (preset?.xmlStateParams?.[config.mixXmlAttr] !== undefined) {
          newDryWet = preset.xmlStateParams[config.mixXmlAttr];
        }
      }
    }

    setAppliedState(engineTrackId, category, clampedIndex, newDryWet);
    return { success: true, dryWet: newDryWet };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return { success: false, error: msg };
  }
}

// ============================================================================
// Dry/Wet Control
// ============================================================================

/**
 * Set the dry/wet mix level for an FX category on a track.
 *
 * @param engineTrackId - the legacy engine track ID
 * @param category - FX category
 * @param value - Dry/wet level 0.0 to 1.0
 */
export async function setFxDryWet(
  engineTrackId: string,
  category: FxCategory,
  value: number
): Promise<{ success: boolean; error?: string }> {
  try {
    const engine: EngineClient = await getSharedEngine();

    const listResult = await engine.getPluginList(engineTrackId);
    if (!listResult.ok || !listResult.data) {
      return { success: false, error: listResult.error || 'Failed to get plugin list' };
    }

    const plugin = findPluginByCategory(listResult.data, category);
    if (!plugin) {
      return { success: false, error: `${category} plugin not loaded on track` };
    }

    const config = FX_PRESET_CONFIGS[category];
    if (!config) {
      return { success: false, error: `No preset config for ${category}` };
    }

    const clamped = Math.max(0, Math.min(1, value));
    const indexMap = await getParameterIndexMap(engine, engineTrackId, plugin.index, plugin.name);

    // Update in-memory state with new dry/wet value
    const existingState = getAppliedState(engineTrackId, category);
    const presetIndex = existingState?.presetIndex ?? 0;
    setAppliedState(engineTrackId, category, presetIndex, clamped);

    if (config.mixInterpolation === 'direct' && config.mixXmlAttr) {
      // Direct via XML state attribute (chorus/phaser — no automatable mix param)
      const preset = config.presets[presetIndex];
      if (config.mixXmlAttr === 'depth' && preset?.xmlStateParams?.['depth'] !== undefined) {
        // Phaser: depth is used as mix proxy — scale preset's full depth by dryWet
        const fullDepth = preset.xmlStateParams['depth'];
        const scaledDepth = fullDepth * clamped;
        await setPluginXmlAttributes(engine, engineTrackId, plugin.index, { [config.mixXmlAttr]: scaledDepth });
      } else {
        // Chorus: mixProportion maps directly 0-1
        await setPluginXmlAttributes(engine, engineTrackId, plugin.index, { [config.mixXmlAttr]: clamped });
      }
    } else if (config.mixInterpolation === 'direct' && config.mixParamName) {
      // Direct: set the automatable mix parameter directly
      const paramIdx = indexMap.get(config.mixParamName);
      if (paramIdx !== undefined) {
        await engine.setPluginParameter(engineTrackId, plugin.index, paramIdx, clamped);
      }
    } else if (config.mixInterpolation === 'gain-scale') {
      // For EQ: scale gain values from preset TARGETS (not current engine values).
      // This is idempotent — calling setFxDryWet multiple times gives the same result.
      const preset = config.presets[presetIndex];
      if (preset) {
        for (const [paramName, targetValue] of Object.entries(preset.params)) {
          if (paramName.toLowerCase().includes('gain')) {
            const paramIdx = indexMap.get(paramName);
            if (paramIdx !== undefined) {
              // At dryWet=0: flat (0), at dryWet=1: full preset gain
              const scaledValue = targetValue * clamped;
              await engine.setPluginParameter(engineTrackId, plugin.index, paramIdx, scaledValue);
            }
          }
        }
      }
    } else if (config.mixInterpolation === 'ratio-scale') {
      // For Compressor: scale from preset TARGETS (not current engine values).
      // Threshold is linear gain (0.01-1.0): 1.0 = no compression.
      // Ratio is inverted (0-0.95): 1.0 = no compression (1:1).
      const preset = config.presets[presetIndex];
      if (preset) {
        const thresholdIdx = indexMap.get('Threshold');
        const ratioIdx = indexMap.get('Ratio');

        if (thresholdIdx !== undefined && preset.params['Threshold'] !== undefined) {
          // At dryWet=0: threshold=1.0 (no compression), at dryWet=1: full preset threshold
          const scaledThreshold = 1.0 + (preset.params['Threshold'] - 1.0) * clamped;
          await engine.setPluginParameter(engineTrackId, plugin.index, thresholdIdx, scaledThreshold);
        }

        if (ratioIdx !== undefined && preset.params['Ratio'] !== undefined) {
          // At dryWet=0: ratio=1.0 (no compression), at dryWet=1: full preset ratio
          const fullRatio = preset.params['Ratio'];
          const scaledRatio = 1.0 + (fullRatio - 1.0) * clamped;
          await engine.setPluginParameter(engineTrackId, plugin.index, ratioIdx, scaledRatio);
        }
      }
    }

    return { success: true };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return { success: false, error: msg };
  }
}

// ============================================================================
// State Query
// ============================================================================

/**
 * Get FX state for a single track by querying the engine plugin list.
 *
 * @param engineTrackId - the legacy engine track ID
 * @returns TrackFxState with booleans for each category
 */
export async function getFxState(
  engineTrackId: string
): Promise<TrackFxState> {
  try {
    const engine: EngineClient = await getSharedEngine();
    const listResult = await engine.getPluginList(engineTrackId);

    if (!listResult.ok || !listResult.data) {
      return { ...EMPTY_FX_STATE };
    }

    return deriveStateFromPlugins(listResult.data);
  } catch (error: unknown) {
    console.error(`[FxToggleService] getFxState error:`, error);
    return { ...EMPTY_FX_STATE };
  }
}

/**
 * Get detailed FX state for a track (enabled + preset + dryWet per category).
 *
 * @param engineTrackId - the legacy engine track ID
 * @returns TrackFxDetailState
 */
export async function getFxDetailState(
  engineTrackId: string
): Promise<TrackFxDetailState> {
  try {
    const engine: EngineClient = await getSharedEngine();
    const listResult = await engine.getPluginList(engineTrackId);

    if (!listResult.ok || !listResult.data) {
      return { ...EMPTY_FX_DETAIL_STATE };
    }

    const state: TrackFxDetailState = { ...EMPTY_FX_DETAIL_STATE };

    for (const plugin of listResult.data) {
      const category = pluginNameToCategory(plugin.name);
      if (category === null) continue;

      const config = FX_PRESET_CONFIGS[category];
      if (!config) continue;

      // Prefer in-memory state (accurate for gain-scale/ratio-scale types)
      const applied = getAppliedState(engineTrackId, category);

      if (applied) {
        state[category] = {
          enabled: plugin.enabled,
          presetIndex: applied.presetIndex,
          dryWet: applied.dryWet,
        };
      } else {
        // Fallback: reverse-engineer from engine params (works for 'direct' types)
        const detail: FxCategoryDetailState = {
          enabled: plugin.enabled,
          presetIndex: 0,
          dryWet: config.defaultDryWet ?? DEFAULT_FX_DRY_WET,
        };

        const paramsResult = await engine.listPluginParameters(engineTrackId, plugin.index);
        if (paramsResult.ok && paramsResult.data) {
          detail.presetIndex = matchPreset(category, paramsResult.data);
          detail.dryWet = readDryWet(category, paramsResult.data);
        }

        state[category] = detail;
      }
    }

    return state;
  } catch (error: unknown) {
    console.error(`[FxToggleService] getFxDetailState error:`, error);
    return { ...EMPTY_FX_DETAIL_STATE };
  }
}

/**
 * Try to determine which preset best matches the current parameter values.
 */
function matchPreset(category: FxCategory, params: PluginParameterInfo[]): number {
  const config = FX_PRESET_CONFIGS[category];
  if (!config) return 0;

  const paramMap = new Map<string, number>();
  for (const p of params) {
    paramMap.set(p.name, p.currentValue);
  }

  let bestIndex = 0;
  let bestScore = Infinity;

  for (let i = 0; i < config.presets.length; i++) {
    const preset = config.presets[i];
    let totalDiff = 0;
    let paramCount = 0;

    for (const [name, targetValue] of Object.entries(preset.params)) {
      const currentValue = paramMap.get(name);
      if (currentValue !== undefined) {
        totalDiff += Math.abs(currentValue - targetValue);
        paramCount++;
      }
    }

    const score = paramCount > 0 ? totalDiff / paramCount : Infinity;
    if (score < bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }

  return bestIndex;
}

/**
 * Read the dry/wet level from current plugin parameters.
 */
function readDryWet(category: FxCategory, params: PluginParameterInfo[]): number {
  const config = FX_PRESET_CONFIGS[category];
  if (!config || !config.mixParamName) return 1.0;

  const mixParam = params.find((p: PluginParameterInfo): boolean => p.name === config.mixParamName);
  if (mixParam) {
    return mixParam.currentValue;
  }
  return 1.0;
}

/**
 * Get FX state for multiple tracks in batch.
 *
 * @param engineTrackIds - Array of the legacy engine track IDs
 * @returns Map of trackId -> TrackFxState
 */
export async function getBatchFxState(
  engineTrackIds: string[]
): Promise<Record<string, TrackFxState>> {
  const result: Record<string, TrackFxState> = {};

  try {
    const engine: EngineClient = await getSharedEngine();

    for (const trackId of engineTrackIds) {
      const listResult = await engine.getPluginList(trackId);
      if (listResult.ok && listResult.data) {
        result[trackId] = deriveStateFromPlugins(listResult.data);
      } else {
        result[trackId] = { ...EMPTY_FX_STATE };
      }
    }
  } catch (error: unknown) {
    console.error(`[FxToggleService] getBatchFxState error:`, error);
    for (const trackId of engineTrackIds) {
      if (!(trackId in result)) {
        result[trackId] = { ...EMPTY_FX_STATE };
      }
    }
  }

  return result;
}

/**
 * Derive TrackFxState from a plugin list.
 * A category is "on" if the plugin is present AND enabled.
 */
function deriveStateFromPlugins(plugins: PluginInfo[]): TrackFxState {
  const state: TrackFxState = { ...EMPTY_FX_STATE };

  for (const plugin of plugins) {
    const category = pluginNameToCategory(plugin.name);
    if (category !== null) {
      state[category] = plugin.enabled;
    }
  }

  return state;
}

/**
 * Validate that a string is a valid FxCategory.
 */
export function isValidFxCategory(value: string): value is FxCategory {
  return FX_CATEGORIES.includes(value as FxCategory);
}

// ============================================================================
// Automation Targeting
// ============================================================================

/** Everything a caller needs to write automation onto a built-in FX. */
export interface FxAutomationTarget {
  /** Index of the FX in the track's plugin chain. */
  pluginIndex: number;
  /** Plugin display name (e.g. "Reverb"). */
  pluginName: string;
  /** Parameter name -> engine parameter index. */
  paramIndex: Map<string, number>;
  /**
   * The category's automatable mix parameter, or null when its dry/wet is NOT
   * a real parameter. Chorus and phaser drive mix through XML state
   * (`mixXmlAttr`), so there is nothing for an automation curve to attach to —
   * callers must surface that rather than silently writing nothing.
   */
  mixParamName: string | null;
}

/**
 * Resolve a track's built-in FX category to an automation target.
 *
 * Shared by the PluginHost FX-automation surface and anything else that needs
 * to address a built-in FX parameter by name rather than by opaque index.
 * Reuses the same category lookup and cached name->index map `setFxDryWet`
 * uses, so automation and direct writes can never disagree about which plugin
 * or which parameter index they mean.
 */
export async function resolveFxAutomationTarget(
  engineTrackId: string,
  category: FxCategory
): Promise<{ ok: true; target: FxAutomationTarget } | { ok: false; error: string }> {
  try {
    const engine: EngineClient = await getSharedEngine();

    const listResult = await engine.getPluginList(engineTrackId);
    if (!listResult.ok || !listResult.data) {
      return { ok: false, error: listResult.error || 'Failed to get plugin list' };
    }

    const plugin = findPluginByCategory(listResult.data, category);
    if (!plugin) {
      return { ok: false, error: `${category} plugin not loaded on track` };
    }

    const paramIndex = await getParameterIndexMap(
      engine,
      engineTrackId,
      plugin.index,
      plugin.name
    );
    if (paramIndex.size === 0) {
      return { ok: false, error: `Could not read parameters for ${plugin.name}` };
    }

    return {
      ok: true,
      target: {
        pluginIndex: plugin.index,
        pluginName: plugin.name,
        paramIndex,
        mixParamName: FX_PRESET_CONFIGS[category]?.mixParamName ?? null,
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Clear all in-memory applied FX state. Test-only helper.
 */
export function _testClearAllAppliedState(): void {
  appliedFxStateMap.clear();
}

/**
 * Clear the cached plugin parameter-name -> index maps. Test-only helper so
 * suites stay order-independent (the cache is keyed by plugin name and is
 * otherwise stable for the lifetime of the process).
 */
export function _testClearParameterCache(): void {
  parameterIndexCache.clear();
}
