/**
 * S-468 (L5 S0, R1/R2/R12): apply a rebuilt FX insert's recipe (raw state, host Dry/Wet, bypass) and READ
 * every result.
 *
 * The three rebuild paths (track FX rebuild on import, track FX copy, panel-bus rebuild) used to fire
 * setRawState and setEnabled and ignore the replies. A refused setRawState left the plugin on its DEFAULT
 * patch, and the blob refresh that follows then captured that default over the user's saved bytes. A
 * refused setEnabled(false) left a bypassed FX audible, and the refresh saved `enabled: true`.
 *
 * Now a refused step removes the half-built insert again (best effort), so the live chain never holds a
 * default-patch or wrongly-enabled copy that a later refresh would capture. The caller keeps the saved
 * recipe as the truth (it reads like a failed load: preserved, retried on the next rebuild).
 */
import type { BridgeResult } from '../../audio-engine/bridge-interface';

export interface FxRecipe {
  pluginId: string;
  enabled: boolean;
  rawState?: string;
  host?: { dry?: number; wet?: number } | null;
}

export interface FxRecipeOps {
  /** plugin.setRawState for the new insert (state null = only the host mix). */
  setRawState(state: string | null, host?: { dry?: number; wet?: number } | null): Promise<BridgeResult<{ success: boolean } | void>>;
  /** plugin.setEnabled / panelBus.setFxEnabled(false) for the new insert. */
  disable(): Promise<BridgeResult<void>>;
  /** plugin.remove / panelBus.removeFx for the new insert (the rollback). */
  remove(): Promise<BridgeResult<void>>;
}

export type FxRecipeOutcome =
  | { ok: true }
  | { ok: false; step: 'state' | 'enabled'; error: string; removed: boolean };

/** True when a setRawState reply confirms the write: ok, and not an explicit `{success:false}`. */
export function rawStateApplied(res: BridgeResult<{ success: boolean } | void>): boolean {
  if (!res.ok) return false;
  const data: unknown = res.data;
  if (data !== null && typeof data === 'object' && 'success' in data) {
    return (data as { success: unknown }).success !== false;
  }
  return true;
}

function errorOf(res: BridgeResult<unknown>, fallback: string): string {
  return res.ok ? fallback : res.error ?? fallback;
}

/**
 * Apply `fx`'s state and bypass to the insert just loaded. On any refused step, remove the insert and
 * report which step failed. Never throws for an engine refusal (a thrown transport fault propagates).
 */
export async function applyFxRecipe(fx: FxRecipe, ops: FxRecipeOps): Promise<FxRecipeOutcome> {
  const host = fx.host ?? null;
  let failed: { step: 'state' | 'enabled'; error: string } | null = null;
  if (host || fx.rawState) {
    const res = await ops.setRawState(fx.rawState ?? null, host);
    if (!rawStateApplied(res)) failed = { step: 'state', error: errorOf(res, 'the engine did not apply the saved state') };
  }
  if (!failed && !fx.enabled) {
    const res = await ops.disable();
    if (!res.ok) failed = { step: 'enabled', error: errorOf(res, 'the engine did not bypass the plugin') };
  }
  if (!failed) return { ok: true };
  let removed = false;
  try {
    removed = (await ops.remove()).ok;
  } catch {
    removed = false;
  }
  return { ok: false, ...failed, removed };
}
