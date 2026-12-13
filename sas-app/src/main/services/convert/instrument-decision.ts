/**
 * S-550 slice A2 (note §1 *Instrument identity (S3)*, R2-S5): v1's load decision for a reused track's instrument,
 * rewritten PURE over `edit-json/1`'s plugin list (the Edit copy's meaning, from the core's one Edit reader) and the
 * DB row. The same functions v1's loader decides through (rack-instrument-pure.ts) decide here, so the copy gets the
 * instrument v1 plays, S-307's reused rack included.
 *
 *   - An Edit plugin is external when its `type` is `vst` (the legacy engine's ExternalPlugin); every other type (volume,
 *     level, the ducker, the legacy engine's built-ins) is furniture or built-in and never an instrument (v1: `internal`).
 *   - Its plugin identifier is rebuilt as the legacy engine reported it: `<format>-<name>-<hex hashCode(filename)>-<uniqueId>`
 *     (`createIdentifierString`; the bundled default `VST3-Surge XT-4e479fad-190e4fbd` is exactly this).
 *   - The classifier is the caller's (a synchronous view of the scan cache the run copied, plus the DB row's own
 *     instrument): pure, no import of the live scan cache.
 */

import {
  dbPresetFitsReusedInstrument,
  planFromRackInstruments,
  rackInstrumentsInSync,
  type RackPluginLike,
  type ReusedTrackInstrumentPlan,
} from '../rack-instrument-pure';

/** An `edit-json/1` plugin, narrowed to what the decision reads (attrs are exact strings; a blob value is ignored). */
export interface EditJsonPlugin {
  position: number;
  attrs: Record<string, unknown>;
}

function attr(p: EditJsonPlugin, k: string): string {
  const v = p.attrs[k];
  return typeof v === 'string' ? v : '';
}

/** The legacy `String::hashCode` (31 × h + c over code points, 32-bit), as unsigned lowercase hex. */
export function identifierHashHex(s: string): string {
  let h = 0;
  for (const ch of s) h = (Math.imul(31, h) + (ch.codePointAt(0) as number)) | 0;
  return (h >>> 0).toString(16);
}

/** The plugin format name written first in an identifier, from the Edit's `filename`. */
export function formatOfFilename(filename: string): 'VST3' | 'AudioUnit' | 'VST' {
  const f = filename.toLowerCase();
  if (f.endsWith('.vst3') || f.endsWith('.vst3/')) return 'VST3';
  if (f.startsWith('audiounit:') || f.endsWith('.component')) return 'AudioUnit';
  return 'VST';
}

/** The identifier the engine would report for an external Edit plugin, or undefined (not external / no id). */
export function editPluginIdentifier(p: EditJsonPlugin): string | undefined {
  if (attr(p, 'type') !== 'vst') return undefined;
  const filename = attr(p, 'filename');
  const name = attr(p, 'name');
  const uniqueId = attr(p, 'uniqueId').toLowerCase().replace(/^0+(?=.)/, '');
  if (!filename || !name || !uniqueId) return undefined;
  return `${formatOfFilename(filename)}-${name}-${identifierHashHex(filename)}-${uniqueId}`;
}

/** An Edit plugin list as the rack v1 reads (`type` external/internal, enabled from the attribute). */
export function rackFromEditPlugins(plugins: readonly EditJsonPlugin[]): RackPluginLike[] {
  return [...plugins]
    .sort((a, b) => a.position - b.position)
    .map((p) => ({
      index: p.position,
      name: attr(p, 'name'),
      identifier: editPluginIdentifier(p),
      type: attr(p, 'type') === 'vst' ? 'external' : 'internal',
      enabled: attr(p, 'enabled') !== '0',
    }));
}

export interface InstrumentClassifierView {
  /** Identifiers the copied scan cache knows as instruments. */
  instrumentIds: ReadonlySet<string>;
  /** Exact names the copied scan cache knows as instruments (the fallback for a plugin with no identifier). */
  instrumentNames: ReadonlySet<string>;
}

/** v1's classifier, synchronous: internal never; identifier first; exact name as the fallback. */
export function classifierFromView(view: InstrumentClassifierView): (p: RackPluginLike) => boolean {
  return (p: RackPluginLike): boolean => {
    if (p.type === 'internal') return false;
    if (p.identifier && view.instrumentIds.has(p.identifier)) return true;
    return view.instrumentNames.has(p.name);
  };
}

export interface InstrumentDecision {
  plan: ReusedTrackInstrumentPlan;
  /** S-307: may the DB `preset_state` be the instrument's state (the rack's instrument is the DB's)? */
  dbPresetFits: boolean;
  /** Further classified instruments behind the first (zombies): dropped and reported. */
  zombies: number;
}

/** The decision for one track: the Edit copy's plugins, the DB row's instrument id, the classifier view. */
export function decideInstrument(
  plugins: readonly EditJsonPlugin[],
  dbInstrumentPluginId: string | null | undefined,
  view: InstrumentClassifierView
): InstrumentDecision {
  const instruments = rackInstrumentsInSync(rackFromEditPlugins(plugins), classifierFromView(view));
  const plan = planFromRackInstruments(instruments);
  const dbPresetFits = plan.kind === 'reuse' ? dbPresetFitsReusedInstrument(plan.instrument, dbInstrumentPluginId) : true;
  return { plan, dbPresetFits, zombies: Math.max(0, instruments.length - 1) };
}
