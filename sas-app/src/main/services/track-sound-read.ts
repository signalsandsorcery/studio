/**
 * Read a track's CURRENT sound as a `TrackSoundSnapshot` (main-process, read-only).
 *
 * Extracted from the PluginHost `getTrackSound` method so BOTH the host (drawer
 * "Import Sound") and the agent `dsl_import_sound` tool resolve a source track's
 * sound through ONE implementation. Branches by the source track's family:
 *   - synth      → the Surge preset in `tracks.preset_state` ({ pluginState, synth:{name} })
 *   - drum       → the scene-data sample path `track:<dbId>:samplePath`
 *   - instrument → the cursor entry's zones in the persisted `:soundHistory`
 *                  (the only place zones survive outside the live engine)
 *
 * project_id scoping is mandatory (CLAUDE.md): scene_id / track ids are reused
 * across projects.
 */

import type DatabaseType from 'better-sqlite3';
import type { TrackSoundSnapshot, InstrumentZone } from '../../shared/types/plugin-sdk.types';
import { familyFromPluginId } from '../tools/lib/track-sound-context';

export function readTrackSound(
  db: DatabaseType.Database,
  sourceTrackDbId: string,
  projectId: string,
  pluginId: string,
): TrackSoundSnapshot | null {
  const family = familyFromPluginId(pluginId);
  if (!family) return null;

  const row = db
    .prepare(
      'SELECT scene_id, preset_state, instrument_plugin_id, instrument_name FROM tracks WHERE id = ? AND project_id = ? LIMIT 1',
    )
    .get(sourceTrackDbId, projectId) as
      | {
          scene_id: string;
          preset_state: string | null;
          instrument_plugin_id: string | null;
          instrument_name: string | null;
        }
      | undefined;
  if (!row) return null;

  // Synth: the Surge preset lives in tracks.preset_state ({ pluginState, synth: { name } }).
  if (family === 'synth') {
    if (!row.preset_state) return null;
    try {
      const parsed = JSON.parse(row.preset_state) as {
        pluginState?: string;
        stateType?: 'raw' | 'valuetree';
        synth?: { name?: string };
      };
      if (!parsed.pluginState) return null;
      // stateType travels with the sound so the apply side picks the matching
      // setter (raw for third-party instruments, ValueTree for Surge). Absent ⇒
      // ValueTree, for presets saved before the raw/ValueTree split.
      return {
        kind: 'preset',
        state: parsed.pluginState,
        label: parsed.synth?.name ?? 'preset',
        stateType: parsed.stateType === 'raw' ? 'raw' : 'valuetree',
        // Which CUSTOM instrument the state belongs to (NULL column = default
        // Surge XT). A scan-catalog product id — the apply side loads a FRESH
        // instance from it; never a reference to the source track's instance.
        ...(row.instrument_plugin_id
          ? {
              instrument: {
                pluginId: row.instrument_plugin_id,
                name: row.instrument_name ?? row.instrument_plugin_id,
              },
            }
          : {}),
      };
    } catch {
      return null;
    }
  }

  // Drums / instruments read this plugin's scene-data, scoped to the source
  // track's own scene.
  const readSceneData = (key: string): unknown => {
    const r = db
      .prepare(
        "SELECT value FROM plugin_data WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ? LIMIT 1",
      )
      .get(pluginId, projectId, row.scene_id, key) as { value: string } | undefined;
    if (!r) return null;
    try {
      return JSON.parse(r.value);
    } catch {
      return null;
    }
  };

  // Instruments: zones survive only inside the persisted sound-history's current entry.
  if (family === 'instrument') {
    const sh = readSceneData(`track:${sourceTrackDbId}:soundHistory`) as
      | { entries?: Array<{ label?: string; descriptor?: unknown }>; cursor?: number }
      | null;
    const entries = sh?.entries;
    if (!entries || entries.length === 0) return null;
    const idx =
      typeof sh?.cursor === 'number' && sh.cursor >= 0 && sh.cursor < entries.length
        ? sh.cursor
        : entries.length - 1;
    const entry = entries[idx];
    const d = entry?.descriptor as
      | { displayName?: string; instrumentId?: string | null; zones?: InstrumentZone[] }
      | undefined;
    if (!d?.zones || !Array.isArray(d.zones) || d.zones.length === 0) return null;
    const displayName = d.displayName ?? row.instrument_name ?? entry?.label ?? 'instrument';
    return {
      kind: 'instrument',
      displayName,
      instrumentId: d.instrumentId ?? null,
      zones: d.zones,
      label: entry?.label ?? displayName,
    };
  }

  // Drum sampler: a single sample path stored in scene-data.
  const samplePath = readSceneData(`track:${sourceTrackDbId}:samplePath`);
  if (typeof samplePath !== 'string' || !samplePath) return null;
  const label = samplePath.split(/[\\/]/).pop() ?? samplePath;
  return { kind: 'sample', samplePath, label };
}
