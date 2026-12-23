import {
  PluginError,
  type PluginPresetInfo,
  type SavePluginPresetOptions,
} from '../../../shared/types/plugin-sdk.types';
import type { PluginHostImplCore } from '../plugin-host-impl';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Plugin-preset CRUD methods (getPluginPresets, savePluginPreset,
 * renamePluginPreset, deletePluginPreset) for PluginHostImpl, extracted as a mixin from
 * plugin-host-impl.ts (god-file split W8). Thin delegations to the protected
 * presetService on PluginHostImplCore.
 */
export function PresetMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  async getPluginPresets(category?: string): Promise<PluginPresetInfo[]> {
    return this.presetService.getPresets(category);
  }

  async savePluginPreset(options: SavePluginPresetOptions): Promise<PluginPresetInfo> {
    return this.presetService.save(options);
  }

  async renamePluginPreset(id: string, name: string): Promise<PluginPresetInfo> {
    return this.presetService.rename(id, name);
  }

  async deletePluginPreset(id: string): Promise<void> {
    const success = this.presetService.delete(id);
    if (!success) {
      throw new PluginError('ENGINE_ERROR', 'Failed to delete preset (may be built-in or not found)');
    }
  }
  };
}
