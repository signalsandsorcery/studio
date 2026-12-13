/**
 * Sampler ensure, strict (S-037, 2026-09-27; Steve's D-025 root fix).
 *
 * Three paths put the built-in Sampler on a track: the drum kit
 * (`drum-kit-service.applyDrumKit`), the pitched instrument sampler
 * (`plugin-host-mixins/instrument.setTrackInstrumentSampler`) and the agent
 * sound apply (`track-sound-apply`). Each one used to read the chain and load
 * a Sampler when none was listed. A FAILED read (plugin.list timed out while a
 * project.save held the engine, 2026-09-26 16:10) came back as "no plugins",
 * so a second Sampler was created on a track that already had one. On a
 * frozen track it landed ENABLED on top of the stem (yapyap track 2019, the
 * doubled clap).
 *
 * The rules here:
 *   - A failed read is never "absent". It is retried once with a longer
 *     budget when it timed out, then it throws ENGINE_ERROR. Nothing loads.
 *   - `restore` (the panel re-arm on scene/project load) only RECONFIGURES:
 *     it never loads a plugin, and it is a no-op on a frozen track (the
 *     frozen chain is disabled; its sound lives in the freeze snapshot).
 *   - A user edit may still load the Sampler when the read succeeded and
 *     listed none.
 */

import { RPC_TIMEOUT, type BridgeResult, type PluginInfo } from '../../audio-engine/bridge-interface';
import { PluginError } from '../../shared/types/plugin-sdk.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/** Budget for the single retry of a timed-out plugin.list (the transport default is 5 s). */
export const PLUGIN_LIST_RETRY_TIMEOUT_MS = 15_000;

export interface StrictPluginListEngine {
  getPluginList(trackId: string, opts?: { timeoutMs?: number }): Promise<BridgeResult<PluginInfo[]>>;
}

export interface SamplerLoadEngine extends StrictPluginListEngine {
  loadBuiltInPlugin(
    trackId: string,
    builtInName: string,
    index?: number
  ): Promise<BridgeResult<{ success: boolean; trackId: string; builtInName: string; index: number }>>;
}

export type PluginListRead = { ok: true; plugins: PluginInfo[] } | { ok: false; error: string };

function isListResult(r: BridgeResult<PluginInfo[]> | undefined | null): r is BridgeResult<PluginInfo[]> & { ok: true; data: PluginInfo[] } {
  return !!r && r.ok === true && Array.isArray(r.data);
}

/**
 * Read a track's plugin chain. A timed-out read is retried ONCE with
 * `PLUGIN_LIST_RETRY_TIMEOUT_MS`; any other failure is final. Never throws.
 */
export async function readPluginListStrict(engine: StrictPluginListEngine, trackId: string): Promise<PluginListRead> {
  const first = await engine.getPluginList(trackId);
  if (isListResult(first)) return { ok: true, plugins: first.data };
  if (first && first.errorCode === RPC_TIMEOUT) {
    const second = await engine.getPluginList(trackId, { timeoutMs: PLUGIN_LIST_RETRY_TIMEOUT_MS });
    if (isListResult(second)) return { ok: true, plugins: second.data };
    return { ok: false, error: second?.error ?? first.error ?? 'plugin.list failed' };
  }
  return { ok: false, error: first?.error ?? 'plugin.list returned nothing' };
}

/** The first built-in Sampler in a chain (by name, the way the apply paths always matched it). */
export function findSamplerIndex(plugins: PluginInfo[]): number {
  // The chain slot is the list position (the engine lists in chain order).
  return plugins.findIndex((p: PluginInfo) => p.name === 'Sampler');
}

/**
 * True when the track (by ENGINE id) has an ACTIVE freeze in this project.
 * False when unknown (no project, DB error): callers only use it to SKIP work.
 */
export async function isEngineTrackFrozen(projectId: string | null, engineTrackId: string): Promise<boolean> {
  if (!projectId) return false;
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sampler-ensure: the music DB rows');
  } catch (err: unknown) {
    console.warn(`[SamplerEnsure] freeze lookup failed for track ${engineTrackId}:`, err instanceof Error ? err.message : err);
    return false;
  }
}

export type EnsureSamplerOutcome =
  | { kind: 'existing'; index: number }
  | { kind: 'loaded'; index: number }
  | { kind: 'skipped'; reason: 'frozen' | 'no-sampler' };

export interface EnsureSamplerArgs {
  engineTrackId: string;
  projectId: string | null;
  /** The panel re-arm: configure only, never load; no-op on a frozen track. */
  restore: boolean;
  /** Log prefix. */
  logContext: string;
  /** What the error names, e.g. "drum sampler" / "instrument sampler". */
  label: string;
}

/**
 * Find the track's Sampler, or (user edits only) load one at the head of the
 * chain. Throws `PluginError('ENGINE_ERROR')` when the chain cannot be read
 * or the load fails. See the module comment for the restore rules.
 */
export async function ensureSampler(engine: SamplerLoadEngine, args: EnsureSamplerArgs): Promise<EnsureSamplerOutcome> {
  const { engineTrackId, projectId, restore, logContext, label } = args;

  if (restore && (await isEngineTrackFrozen(projectId, engineTrackId))) {
    console.log(`[${logContext}] ${label} re-arm skipped: track ${engineTrackId} is FROZEN (its sound is the freeze snapshot)`);
    return { kind: 'skipped', reason: 'frozen' };
  }

  const read = await readPluginListStrict(engine, engineTrackId);
  if (!read.ok) {
    throw new PluginError(
      'ENGINE_ERROR',
      `Could not read the plugin chain of track ${engineTrackId} (${read.error}); not creating a ${label} on an unknown chain`,
      { trackId: engineTrackId }
    );
  }

  const existing = findSamplerIndex(read.plugins);
  if (existing >= 0) return { kind: 'existing', index: existing };

  if (restore) {
    console.warn(
      `[${logContext}] ${label} re-arm skipped: track ${engineTrackId} has no Sampler, and a re-arm never adds one (S-037)`
    );
    return { kind: 'skipped', reason: 'no-sampler' };
  }

  const loadRes = await engine.loadBuiltInPlugin(engineTrackId, 'sampler', 0);
  if (!loadRes.ok || !loadRes.data) {
    throw new PluginError('ENGINE_ERROR', `Failed to load ${label}: ${loadRes.error ?? 'Unknown error'}`);
  }
  return { kind: 'loaded', index: loadRes.data.index };
}
