/**
 * S-550 slice A2 (note §1 *Instrument identity (S3)*): the PURE half of rack-instrument-guard.ts. v1's own load
 * decision for a REUSED track's instrument (S-040, S-307), as functions over a plugin list the caller already holds
 * and a synchronous classifier: no engine, no scan-cache import. rack-instrument-guard.ts runs the live engine read
 * and its async classifier, then decides through these; the copy converter decides over `edit-json/1`'s plugin list.
 */

export interface RackInstrumentEntry {
  index: number;
  name: string;
  identifier?: string;
  enabled: boolean;
}

/** What the project loader does about a REUSED track's instrument (S-040). */
export type ReusedTrackInstrumentPlan =
  /** The rack already carries one: reuse it, load nothing. */
  | { kind: 'reuse'; instrument: RackInstrumentEntry }
  /** The rack was read and carries none: load one. */
  | { kind: 'load' }
  /** The rack could not be read: skip the instrument step (no load, no preset apply); the next load retries. */
  | { kind: 'skip'; reason: string };

/** The bundled default instrument that a NULL `tracks.instrument_plugin_id` stands for. */
export const DEFAULT_INSTRUMENT_ID = 'VST3-Surge XT-4e479fad-190e4fbd';

export interface RackPluginLike {
  index: number;
  name: string;
  identifier?: string;
  type?: string;
  enabled: boolean;
}

/** The instruments of a chain, in rack order, by a synchronous classifier (a classifier error: not an instrument). */
export function rackInstrumentsInSync(
  plugins: ReadonlyArray<RackPluginLike>,
  classify: (plugin: RackPluginLike) => boolean
): RackInstrumentEntry[] {
  const out: RackInstrumentEntry[] = [];
  for (const plugin of plugins) {
    let isInstrument = false;
    try {
      isInstrument = classify(plugin);
    } catch {
      isInstrument = false;
    }
    if (isInstrument) out.push({ index: plugin.index, name: plugin.name, identifier: plugin.identifier, enabled: plugin.enabled });
  }
  return out;
}

/** The decision once the rack's instruments are known: the first one is reused, none means load. */
export function planFromRackInstruments(instruments: readonly RackInstrumentEntry[]): ReusedTrackInstrumentPlan {
  const first = instruments[0];
  return first ? { kind: 'reuse', instrument: first } : { kind: 'load' };
}

/**
 * S-307 — may the loader apply a REUSED track's DB `preset_state` to the instrument its rack already
 * carries? Only when that instrument is the one the DB records (NULL = the default Surge XT): the
 * blob is that plugin's state. A rack whose instrument differs holds a swap the DB never recorded
 * (it lived only in the engine and the .sasproj); pushing the DB blob into it overwrites the sound
 * the user chose with another plugin's state (a Surge ValueTree into Serum). Then the rack's
 * instrument keeps its .sasproj state and the caller reports the mismatch. An engine that reports no
 * identifier cannot be checked: true, as before.
 */
export function dbPresetFitsReusedInstrument(
  reused: Pick<RackInstrumentEntry, 'identifier'>,
  dbInstrumentPluginId: string | null | undefined
): boolean {
  if (!reused.identifier) return true;
  return reused.identifier === (dbInstrumentPluginId ?? DEFAULT_INSTRUMENT_ID);
}
