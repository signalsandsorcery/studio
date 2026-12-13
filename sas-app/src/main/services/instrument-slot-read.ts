/**
 * Strict instrument-slot reads (S-040, Steve's D-027 "6 other doubling paths").
 *
 * `engine.loadPlugin` always INSERTS. Six paths used to look the track's
 * instrument up with `getPluginIndexSafe` / `getInstrumentPluginIndexSafe` (or
 * `getTrackPlugins` / `findRackInstruments`, which return [] on a failed read)
 * and load one when the lookup came back "not found". A FAILED or timed-out
 * plugin.list (the engine busy with a project.save, 2026-09-26) came back the
 * same way, so a track that already had its synth got a second one: the S-037
 * Sampler bug, for instruments. S-039 fixed `track-sound-apply.applySynth`.
 *
 * The rule, structurally (never by matching an error string):
 *   - a read that SUCCEEDED and lists no such plugin is "absent": the caller
 *     may load one;
 *   - a read that FAILED (`readFailed`) is "unreadable": nothing is loaded.
 *     A timed-out read (`errorCode` RPC_TIMEOUT) is retried ONCE with the
 *     longer budget first, the way `readPluginListStrict` does.
 * Each caller maps "unreadable" onto its own error shape with the code
 * `chain_unreadable` and `chainUnreadableMessage`.
 *
 * The lookups go through plugin-utils on purpose: the tool suites mock that
 * module as their engine boundary.
 */

import { RPC_TIMEOUT } from '../../audio-engine/bridge-interface';
import {
  getInstrumentPluginIndexSafe,
  getPluginIndexSafe,
  type PluginListReadOptions,
  type PluginSearchResult,
} from '../../audio-engine/plugin-utils';
import { PLUGIN_LIST_RETRY_TIMEOUT_MS } from './sampler-ensure';
import { engineFailureRemediation, mkRemediation } from './next-steps-engine';
import type { Remediation } from '../../shared/types/tool-result';

/** The typed code every path returns for an unread chain. */
export const CHAIN_UNREADABLE = 'chain_unreadable' as const;
export type ChainUnreadableCode = typeof CHAIN_UNREADABLE;

export type InstrumentSlotLookup =
  | { kind: 'found'; pluginIndex: number; search: PluginSearchResult }
  /** The read succeeded and lists none: the caller may load one. */
  | { kind: 'absent'; search: PluginSearchResult }
  /** The read failed (after the one timeout retry): load NOTHING. */
  | { kind: 'unreadable'; error: string; errorCode?: string };

type Lookup = (opts?: PluginListReadOptions) => Promise<PluginSearchResult>;

async function lookupStrict(lookup: Lookup): Promise<InstrumentSlotLookup> {
  let search = await lookup();
  if (!search.found && search.readFailed && search.errorCode === RPC_TIMEOUT) {
    search = await lookup({ timeoutMs: PLUGIN_LIST_RETRY_TIMEOUT_MS });
  }
  if (search.found) return { kind: 'found', pluginIndex: search.pluginIndex, search };
  if (search.readFailed) {
    return {
      kind: 'unreadable',
      error: search.error ?? 'the plugin list could not be read',
      ...(search.errorCode !== undefined ? { errorCode: search.errorCode } : {}),
    };
  }
  return { kind: 'absent', search };
}

/** The track's plugin named `pluginName` (e.g. 'Surge XT'), read strictly. Never throws for a failed read. */
export function lookupNamedPluginSlot(
  engine: Parameters<typeof getPluginIndexSafe>[0],
  trackId: string,
  pluginName: string
): Promise<InstrumentSlotLookup> {
  return lookupStrict((opts?: PluginListReadOptions) =>
    opts ? getPluginIndexSafe(engine, trackId, pluginName, opts) : getPluginIndexSafe(engine, trackId, pluginName)
  );
}

/** The track's instrument (its first non-utility plugin), read strictly. Never throws for a failed read. */
export function lookupInstrumentSlot(
  engine: Parameters<typeof getInstrumentPluginIndexSafe>[0],
  trackId: string
): Promise<InstrumentSlotLookup> {
  return lookupStrict((opts?: PluginListReadOptions) =>
    opts ? getInstrumentPluginIndexSafe(engine, trackId, opts) : getInstrumentPluginIndexSafe(engine, trackId)
  );
}

/**
 * The one refusal text: what could not be read, that nothing was loaded (the
 * track may already carry it), and that nothing changed.
 */
export function chainUnreadableMessage(trackLabel: string, what: string, error: string): string {
  return (
    `Could not read the plugin chain of "${trackLabel}" (${error}), so ${what} was not loaded: ` +
    'the track may already have one, and loading on an unknown chain would stack a second instrument. ' +
    'Nothing was changed; try again once the engine answers.'
  );
}

/** A thrown `chain_unreadable` (for the paths whose error shape is a throw). */
export class ChainUnreadableError extends Error {
  readonly code: ChainUnreadableCode = CHAIN_UNREADABLE;
  constructor(message: string) {
    super(message);
    this.name = 'ChainUnreadableError';
  }
}

/**
 * The agent's recovery hint for `chain_unreadable`: the engine did not answer
 * the plugin-chain read, nothing was loaded or changed, and the same call can
 * be retried (the read, not a load, is what failed).
 *
 * S-468 H4: with the read's `errorCode`, a METHOD_NOT_FOUND / NOT_AVAILABLE
 * (this engine build does not serve plugin.list) is `engine_feature_unavailable`
 * and NOT retryable: the same call would fail the same way for ever.
 */
export function chainUnreadableRemediation(message: string, errorCode?: string): Remediation {
  if (errorCode !== undefined && errorCode !== RPC_TIMEOUT) {
    const mapped = engineFailureRemediation({ error: message, errorCode }, { reason: message });
    if (mapped.category === 'engine_feature_unavailable') return mapped;
  }
  return mkRemediation('engine_unreachable', {
    reason: message,
    fix:
      'The engine did not answer the plugin-chain read, so nothing was loaded or changed. Retry the same call once ' +
      'the engine answers (a project save can hold it for a few seconds).',
    retryable: true,
  });
}
