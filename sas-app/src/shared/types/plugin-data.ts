/**
 * Plugin-data domain types: the scoped key-value data and presets that plugins (and a few host features) keep per
 * project, scene or arrangement. Moved here from the retired music database's row types (music-engine/types/database.ts).
 */

/**
 * Scopes for plugin data storage. `'arrangement'` (scope_id = the arrangement id) holds HOST rows only — the
 * compose-mute-split marker (`sas:arranger`, S-210) and the song lyric document (`sas:lyrics`, S-406); plugins never
 * see it (scoped-data offers project and scene scope only).
 */
export type PluginDataScope = 'project' | 'scene' | 'global' | 'arrangement';

/**
 * Plugin data table row
 * Migration 045: Scoped key-value data for plugins
 */
export interface PluginDataRow {
  id: string;
  plugin_id: string;
  project_id: string;
  scope: PluginDataScope;
  scope_id: string; // '' for project/global scope, scene_id for scene scope, arrangement id for arrangement scope
  key: string;
  value: string; // JSON-serialized
  created_at: string;
  updated_at: string;
}

/**
 * Plugin presets table row
 * Migration 047: Plugin-specific presets
 */
export interface PluginPresetRow {
  id: string;
  plugin_id: string;
  name: string;
  category: string | null;
  data: string; // JSON-serialized
  is_built_in: number; // SQLite boolean (0 or 1)
  version: string | null;
  created_at: string;
  updated_at: string;
}
