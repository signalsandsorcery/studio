
import type { PluginPresetRow } from '../../shared/types/plugin-data';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export interface PluginPresetData {
  id: string;
  name: string;
  category: string | null;
  isBuiltIn: boolean;
  data: Record<string, unknown>;
}

export class PluginPresetService {
  private readonly pluginId: string;

  constructor(pluginId: string) {
    this.pluginId = pluginId;
  }

  /**
   * Get all presets for this plugin, optionally filtered by category.
   */
  getPresets(_category?: string): PluginPresetData[] {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-preset-service: the music DB rows');
  }

  /**
   * Get a single preset by ID.
   */
  getById(_id: string): PluginPresetData | null {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-preset-service: the music DB rows');
  }

  /**
   * Save a new user preset.
   */
  save(_options: { name: string; category?: string; data: Record<string, unknown> }): PluginPresetData {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-preset-service: the music DB rows');
  }

  /**
   * Delete a preset by ID. Cannot delete built-in presets.
   */
  delete(_id: string): boolean {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-preset-service: the music DB rows');
  }

  /**
   * Get unique categories for this plugin's presets.
   */
  getCategories(): string[] {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-preset-service: the music DB rows');
  }

  private rowToPreset(row: PluginPresetRow): PluginPresetData {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(row.data) as Record<string, unknown>;
    } catch {
      data = {};
    }

    return {
      id: row.id,
      name: row.name,
      category: row.category,
      isBuiltIn: row.is_built_in === 1,
      data,
    };
  }
}
