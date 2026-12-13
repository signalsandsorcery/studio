
import type { PluginDataRow, PluginDataScope } from '../../shared/types/plugin-data';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export class PluginDataService {
  private readonly pluginId: string;
  private readonly projectId: string;

  constructor(pluginId: string, projectId: string) {
    this.pluginId = pluginId;
    this.projectId = projectId;
  }

  /**
   * Get a single value by scope and key.
   * Returns the parsed JSON value, or null if not found.
   */
  get<T = unknown>(_scope: PluginDataScope, _scopeId: string | null, _key: string): T | null {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-data-service: the music DB rows');
  }

  /**
   * Set a value by scope and key. Upserts (insert or replace).
   */
  set(_scope: PluginDataScope, _scopeId: string | null, _key: string, _value: unknown): void {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-data-service: the music DB rows');
  }

  /**
   * Delete a single key.
   */
  delete(_scope: PluginDataScope, _scopeId: string | null, _key: string): void {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-data-service: the music DB rows');
  }

  /**
   * Get all key-value pairs for a given scope (and optional scope_id).
   */
  getAll(_scope: PluginDataScope, _scopeId: string | null): Record<string, unknown> {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-data-service: the music DB rows');
  }

  /**
   * Re-key all plugin_data entries when a track's engine_track_id changes.
   * Finds keys matching `track:{oldEngineId}:*` and renames the prefix to
   * `track:{newEngineId}:`. Uses a transaction for atomicity. Handles
   * UNIQUE conflicts by keeping the row with the more recent updated_at.
   * Returns the number of keys migrated. No-op when IDs match or no keys exist.
   */
  rekeyTrackData(
    scope: PluginDataScope,
    scopeId: string | null,
    oldEngineId: string,
    newEngineId: string
  ): number {
    if (oldEngineId === newEngineId) return 0;

    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-data-service: the music DB rows');
  }

  /**
   * Get all plugin_data rows for this plugin/project (for export).
   */
  getAllRows(): PluginDataRow[] {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-data-service: the music DB rows');
  }

  /**
   * Get all plugin_data rows for a project (across all plugins) for export.
   */
  static getAllForProject(_projectId: string): PluginDataRow[] {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-data-service: the music DB rows');
  }

  /**
   * Bulk import plugin data rows (for .sasproj import).
   * Preserves plugin_id even if the plugin is not currently installed.
   */
  static importRows(
    _projectId: string,
    _rows: Array<{
      pluginId: string;
      scope: string;
      scopeId: string | null;
      key: string;
      value: string;
    }>
  ): void {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-data-service: the music DB rows');
  }
}
