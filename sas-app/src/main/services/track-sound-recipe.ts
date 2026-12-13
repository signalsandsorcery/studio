/**
 * Track sound recipe — the ONE description of "everything that decides what a
 * track SOUNDS like", shared by every render cache in the app.
 *
 * Three caches key their entries on a content hash:
 *   - `track_freezes.freeze_hash`  (track-freeze-service — the ❄ stem)
 *   - `renders.content_hash`       (content-hash-service — scene/transition renders)
 *   - `layer_stems.content_hash`   (layer-render-service — per-layer stems)
 *
 * Each one hashed only what it could see on the `tracks` row. But a track's
 * sound is NOT fully described by that row: the drum panel's sample, the
 * instrument sampler's zones, hat/tom interplay sources, bass voice meta and
 * the transition designer's fades all live in `plugin_data` under per-track
 * keys (`track:<dbId>:<suffix>`). Swapping a drum sample changes NOTHING on
 * the tracks row except `instrument_name` — so every cache answered "fresh"
 * and replayed the OLD audio.
 *
 * (2026-08-09 bug report: change a drum track's sound twice, hit Freeze, and
 * the FIRST sample plays back — `freezeTrackByEngineId` recomputed the same
 * hash, found the old row, and re-installed the old stem without rendering.)
 *
 * This module is the fix and the rule: **cache invalidation reads a track's
 * sound through here**. A panel that persists a new per-track key is covered
 * the day it ships, instead of silently serving stale audio until someone
 * remembers to extend three separate hash functions.
 *
 * Bias: OVER-invalidate. A needless re-render costs seconds; a stale cache
 * hit plays the wrong audio and reads as a corrupted project.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import type Database from 'better-sqlite3';

/**
 * Per-track `plugin_data` key suffixes that do NOT affect audio, and so must
 * not stale a render. Everything else counts — the default is "this changes
 * the sound", so a new key is covered without touching this file.
 *
 * - `prompt`      — the generation prompt text. Typing it changes nothing;
 *                   GENERATING from it rewrites `tracks.midi_hash`, which
 *                   every cache already hashes.
 * - `description` — free-text panel annotation.
 */
export const NON_AUDIO_TRACK_DATA_SUFFIXES: ReadonlySet<string> = new Set([
  'prompt',
  'description',
]);

/** `track:<dbId>:` — the namespace panels persist per-track state under. */
export function trackDataKeyPrefix(trackDbId: string): string {
  return `track:${trackDbId}:`;
}

interface PluginDataRow {
  plugin_id: string;
  scope: string;
  scope_id: string;
  key: string;
  value: string;
}

/** Escape LIKE wildcards so an id containing `%`/`_` can't over-match. */
function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (c: string) => `\\${c}`);
}

/**
 * Digest of everything the PANELS persist about this track's sound — the half
 * of the recipe that does not live on the `tracks` row.
 *
 * Scope-agnostic on purpose: the drum sample rides `scope='scene'`, a
 * scene-less track's external-FX blob rides `scope='project'`, and the
 * transition designer writes its fades under the transition's scene id. All
 * of them are keyed `track:<dbId>:…`, so the KEY is the scoping — not the
 * scope column.
 *
 * Returns `null` when the track has no per-track panel data. That is the
 * conditional-append contract every caller relies on: a track whose sound is
 * fully described by its `tracks` row hashes byte-identically to before this
 * module existed, so no existing cache entry is invalidated by its arrival.
 *
 * Pure read, never throws — a cache hash must not be able to break a freeze.
 */
export function trackPanelSoundDigest(
  db: Database.Database,
  projectId: string,
  trackDbId: string
): string | null {
  if (!projectId || !trackDbId) return null;
  try {
    const prefix = trackDataKeyPrefix(trackDbId);
    const rows = db
      .prepare(
        `SELECT plugin_id, scope, scope_id, key, value
         FROM plugin_data
         WHERE project_id = ? AND key LIKE ? ESCAPE '\\'`
      )
      .all(projectId, `${escapeLike(prefix)}%`) as PluginDataRow[];

    const relevant = rows
      // The LIKE is a pre-filter; the exact prefix check is the real guard.
      .filter((r: PluginDataRow) => r.key.startsWith(prefix))
      .filter((r: PluginDataRow) => !NON_AUDIO_TRACK_DATA_SUFFIXES.has(r.key.slice(prefix.length)))
      // IMPORT-STABLE MATERIAL ONLY (the content-hash-service contract): a
      // `.sasproj` import regenerates every track and scene DB id, and
      // `remapPluginDataTrackKey` rewrites these keys onto the new ids. So the
      // digest hashes the key's SUFFIX, never the full key, and drops
      // `scope_id` (the scene UUID) entirely - hashing either would stale
      // every render and freeze in an imported project. `plugin_id` and
      // `scope` are authored constants and survive the round-trip.
      .map((r: PluginDataRow): [string, string, string, string] => [
        r.scope,
        r.plugin_id,
        r.key.slice(prefix.length),
        r.value,
      ])
      .sort((a, b) => a.join(' ').localeCompare(b.join(' ')));

    if (relevant.length === 0) return null;
    return createHash('md5').update(JSON.stringify(relevant)).digest('hex');
  } catch {
    // A missing plugin_data table (very old DB) must not break rendering.
    return null;
  }
}

/**
 * Digest of the track's MIDI CONTENT.
 *
 * Reads `tracks.midi_data` — the notes JSON, rewritten on every MIDI save
 * (`saveTrackData` / `saveTrackMidi` in project-binding-service). NOT
 * `tracks.midi_hash`: that column is DEAD. Nothing in the app has ever
 * written it, so it is NULL on every real track, and every cache that
 * hashed it was hashing a constant — a MIDI edit invalidated nothing.
 * (2026-08-09: NULL on all 47 tracks of the reporting project.)
 *
 * `midi_hash` is still consulted as a fallback in case anything ever starts
 * populating it. Returns `null` when the track has no MIDI — conditional-
 * append, so a track that never had notes keeps its existing hashes.
 */
export function trackMidiDigest(
  db: Database.Database,
  projectId: string,
  trackDbId: string
): string | null {
  try {
    const row = db
      .prepare('SELECT midi_data, midi_hash FROM tracks WHERE id = ? AND project_id = ?')
      .get(trackDbId, projectId) as
      | { midi_data: string | Buffer | null; midi_hash: string | null }
      | undefined;
    if (!row) return null;
    const raw = Buffer.isBuffer(row.midi_data)
      ? row.midi_data.toString('utf8')
      : row.midi_data;
    // '[]' is a real value (an emptied clip) and must hash differently from
    // "never had MIDI" — only NULL/'' count as absent.
    if (raw !== null && raw !== undefined && raw !== '') {
      return createHash('md5').update(raw).digest('hex');
    }
    return row.midi_hash ?? null;
  } catch {
    return null;
  }
}

/**
 * Full per-track sound digest — the panel half PLUS everything on the track's
 * own row. Used by caches whose key has no room to carry the fields
 * individually (`layer_stems.content_hash`).
 *
 * Unlike {@link trackPanelSoundDigest} this ALWAYS returns a digest: callers
 * fold it in unconditionally and pair it with a cache-version bump, because
 * the fields it covers (preset, MIDI, instrument, volume, pan) were simply
 * absent from that hash before — leaving them out is the bug, not a
 * compatibility promise worth keeping.
 *
 * `volume`/`pan` are included by default: per-layer stems bake the fader
 * (only the freeze recipe neutralizes it). Callers that neutralize must fold
 * their own flag in — layer-render-service already does.
 *
 * `opts.excludeMix` (2026-08-12, arranger mix carryover): bit-honest
 * FADER-NEUTRAL stems carry the mix as manifest metadata instead of baked
 * audio, so volume/pan must NOT stale their cache — a fader move becomes a
 * metadata-only push, not a full re-render/re-upload. Conditional: every
 * existing caller (absent opts) keeps byte-identical digests.
 */
export function trackSoundRecipeDigest(
  db: Database.Database,
  projectId: string,
  trackDbId: string,
  kind: 'synth' | 'sample' | 'audio',
  opts?: { excludeMix?: boolean }
): string {
  const excludeMix = opts?.excludeMix === true;
  const parts: Array<[string, string]> = [];

  try {
    if (kind === 'synth') {
      const row = db
        .prepare(
          `SELECT role, plugin_type, instrument_plugin_id, instrument_name,
                  preset_state, volume, pan
           FROM tracks WHERE id = ? AND project_id = ?`
        )
        .get(trackDbId, projectId) as
        | {
            role: string | null;
            plugin_type: string | null;
            instrument_plugin_id: string | null;
            instrument_name: string | null;
            preset_state: string | null;
            volume: number | null;
            pan: number | null;
          }
        | undefined;
      if (row) {
        parts.push(['role', row.role ?? '']);
        parts.push(['pluginType', row.plugin_type ?? '']);
        parts.push(['instrument', row.instrument_plugin_id ?? '']);
        parts.push(['instrumentName', row.instrument_name ?? '']);
        parts.push([
          'preset',
          row.preset_state ? createHash('md5').update(row.preset_state).digest('hex') : '',
        ]);
        // midi_hash is dead (never written); the real content is midi_data.
        parts.push(['midi', trackMidiDigest(db, projectId, trackDbId) ?? '']);
        if (!excludeMix) {
          parts.push(['volume', String(row.volume ?? '')]);
          parts.push(['pan', String(row.pan ?? '')]);
        }
      }
    } else if (kind === 'audio') {
      parts.push(['audio', audioRecipeDigest(db, projectId, trackDbId, excludeMix) ?? '']);
    } else {
      const row = db
        .prepare(
          `SELECT st.sample_id AS sample_id, st.volume AS volume, st.pan AS pan,
                  s.md5_hash AS md5_hash
           FROM sample_tracks st
           LEFT JOIN samples s ON s.id = st.sample_id
           WHERE st.id = ? AND st.project_id = ?`
        )
        .get(trackDbId, projectId) as
        | {
            sample_id: string | null;
            volume: number | null;
            pan: number | null;
            md5_hash: string | null;
          }
        | undefined;
      if (row) {
        // md5 of the file content is the identity that survives import; the
        // sample_id is a fallback for rows whose md5 was never computed.
        parts.push(['sampleMd5', row.md5_hash ?? '']);
        parts.push(['sampleId', row.sample_id ?? '']);
        if (!excludeMix) {
          parts.push(['volume', String(row.volume ?? '')]);
          parts.push(['pan', String(row.pan ?? '')]);
        }
      }
    }
  } catch {
    /* unreadable row — the panel digest below still contributes */
  }

  parts.push(['panel', trackPanelSoundDigest(db, projectId, trackDbId) ?? '']);

  return createHash('md5').update(JSON.stringify(parts)).digest('hex');
}

/**
 * An AUDIO layer's sound (audio_tracks: the stems panel, recordings, rendered
 * voices — S-063b arranges them): the clip's file — path, size and mtime, a
 * cheap identity that changes when the audio is replaced or reprocessed in
 * place — its alignment offset and cue points, and (unless `excludeMix`) its
 * fader. Null when the row is gone.
 */
export function audioRecipeDigest(db: Database.Database, projectId: string, trackDbId: string, excludeMix = false): string | null {
  const row = db
    .prepare(
      `SELECT processed_file_path, raw_file_path, offset_samples, cue_points_json, volume
       FROM audio_tracks WHERE id = ? AND project_id = ?`
    )
    .get(trackDbId, projectId) as
    | { processed_file_path: string | null; raw_file_path: string | null; offset_samples: number | null; cue_points_json: string | null; volume: number | null }
    | undefined;
  if (!row) return null;
  const file = row.processed_file_path || row.raw_file_path || '';
  let size = '';
  let mtime = '';
  if (file) {
    try {
      const st = fs.statSync(file);
      size = String(st.size);
      mtime = String(Math.round(st.mtimeMs));
    } catch {
      /* a missing file: the path alone (a render of it fails anyway) */
    }
  }
  const parts: Array<[string, string]> = [
    ['file', file],
    ['size', size],
    ['mtime', mtime],
    ['offset', String(row.offset_samples ?? 0)],
    ['cues', row.cue_points_json ?? ''],
  ];
  if (!excludeMix) parts.push(['volume', String(row.volume ?? '')]);
  return createHash('md5').update(JSON.stringify(parts)).digest('hex');
}
