/**
 * The legacy engine's Dry / Wet Level around an external plugin (S-109 engine,
 * S-110 app): kept OUTSIDE the plugin's own chunk, so every recipe that
 * moves a plugin's sound — the panelBus blob, the arrangement's bus FX, a
 * rebuild from the blob — carries `{rawState, host}`, never `rawState` alone.
 *
 * Comparisons follow the engine's rule (json-rpc-reference, S-109): an
 * instance is compared with the recipe READ FROM IT, never with another
 * instance's read-back (plugins re-serialise the same setting differently).
 * `pluginRecipeDigest` reproduces the engine's `fullDigest` bit for bit.
 */
import { createHash } from 'crypto';

import type { PluginHostMix } from '../../audio-engine/arrangement-types';

export type { PluginHostMix } from '../../audio-engine/arrangement-types';

/** the legacy engine's defaults (what an absent `host` means). */
export const DEFAULT_HOST_MIX: PluginHostMix = { dry: 0, wet: 1 };

export function isPluginHostMix(value: unknown): value is PluginHostMix {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const unit = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
  return unit(v.dry) && unit(v.wet);
}

/** A stored / received host mix, or null when absent or malformed. */
export function hostMixOf(value: unknown): PluginHostMix | null {
  return isPluginHostMix(value) ? { dry: value.dry, wet: value.wet } : null;
}

/**
 * Which of a plugin's Dry / Wet carry automation (engine S-123, on
 * getRawState's `host.automated`): automation wins over a set value, so an
 * automated key is never set or verified. Null: the engine didn't say (an
 * engine before S-123) — treat as not automated.
 */
export interface HostAutomation {
  dry: boolean;
  wet: boolean;
}

export function hostAutomationOf(host: unknown): HostAutomation | null {
  if (!host || typeof host !== 'object') return null;
  const automated = (host as { automated?: unknown }).automated;
  if (!automated || typeof automated !== 'object') return null;
  const a = automated as Record<string, unknown>;
  return { dry: a.dry === true, wet: a.wet === true };
}

/** Parts per million, as the engine digests them (the legacy engine stores float32: 0.3 reads 0.30000001…, still 300000). */
export function ppm(value: number): number {
  return Math.round(value * 1e6);
}

/** Same Dry/Wet to 1 ppm; absent = the legacy engine's defaults. */
export function sameHostMix(a: PluginHostMix | null | undefined, b: PluginHostMix | null | undefined): boolean {
  const x = a ?? DEFAULT_HOST_MIX;
  const y = b ?? DEFAULT_HOST_MIX;
  return ppm(x.dry) === ppm(y.dry) && ppm(x.wet) === ppm(y.wet);
}

/** One plugin's full recipe: its chunk and its Dry/Wet. */
export interface PluginRecipe {
  rawState: string | null;
  host: PluginHostMix | null;
}

/** The same sound: identical chunk bytes and the same Dry/Wet. */
export function sameRecipe(a: PluginRecipe, b: PluginRecipe): boolean {
  return a.rawState === b.rawState && sameHostMix(a.host, b.host);
}

/**
 * The engine's `fullDigest` of a stored `{state, host}`:
 * sha256hex(sha256hex(bytes) + "|dry:<ppm>;wet:<ppm>"), bytes = base64-decoded state.
 */
export function pluginRecipeDigest(rawState: string, host: PluginHostMix | null | undefined): string {
  const mix = host ?? DEFAULT_HOST_MIX;
  const raw = createHash('sha256').update(Buffer.from(rawState, 'base64')).digest('hex');
  return createHash('sha256').update(`${raw}|dry:${ppm(mix.dry)};wet:${ppm(mix.wet)}`).digest('hex');
}
